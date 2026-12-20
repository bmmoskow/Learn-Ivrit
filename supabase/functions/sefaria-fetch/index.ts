import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders, CACHE_CONFIG, getSefariaUrl, isEmptySefariaPassage } from "./config.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 200,
      headers: corsHeaders,
    });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Check for authentication (optional - guests allowed for read-only access)
    const authHeader = req.headers.get("Authorization");
    let userId: string | null = null;

    if (authHeader) {
      const token = authHeader.replace("Bearer ", "");
      const { data: { user }, error: authError } = await supabase.auth.getUser(token);

      if (!authError && user) {
        userId = user.id;
        console.log(`Authenticated request from user: ${userId}`);
      } else {
        // Guest mode - allow read-only access without valid token
        console.log("Guest mode access (no valid token)");
      }
    } else {
      console.log("Guest mode access (no auth header)");
    }

    const url = new URL(req.url);
    const reference = url.searchParams.get("reference");

    if (!reference) {
      return new Response(
        JSON.stringify({ error: "Reference parameter is required" }),
        {
          status: 400,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/json",
          },
        }
      );
    }

    const now = new Date();
    const maxAgeDate = new Date(now.getTime() - CACHE_CONFIG.maxAgeDays * 24 * 60 * 60 * 1000);
    const staleDate = new Date(now.getTime() - CACHE_CONFIG.staleAfterDays * 24 * 60 * 60 * 1000);

    const { error: deleteError } = await supabase
      .from("sefaria_cache")
      .delete()
      .lt("cached_at", maxAgeDate.toISOString())
      .lt("last_accessed", staleDate.toISOString());

    if (deleteError) {
      console.error("Cache cleanup error:", deleteError);
    }

    const normalizedRef = reference.trim();

    const { data: cached, error: cacheError } = await supabase
      .from("sefaria_cache")
      .select("*")
      .eq("reference", normalizedRef)
      .maybeSingle();

    if (cached && !cacheError) {
      console.log(`Cache hit for ${normalizedRef}`);

      await supabase
        .from("sefaria_cache")
        .update({
          last_accessed: new Date().toISOString(),
          access_count: cached.access_count + 1,
        })
        .eq("id", cached.id);

      return new Response(JSON.stringify(cached.content), {
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
          "X-Cache": "HIT",
        },
      });
    }

    console.log(`Cache miss for ${normalizedRef}, fetching from Sefaria`);

    const sefariaUrl = getSefariaUrl(normalizedRef);
    const sefariaResponse = await fetch(sefariaUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0',
      },
    });

    if (!sefariaResponse.ok) {
      const errorText = await sefariaResponse.text();
      console.error(`Sefaria API error for ${normalizedRef}: ${sefariaResponse.status}`);
      console.error(`Error details: ${errorText}`);

      return new Response(
        JSON.stringify({
          error: `Sefaria API returned ${sefariaResponse.status}`,
          reference: normalizedRef,
          details: errorText
        }),
        {
          status: sefariaResponse.status,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/json",
          },
        }
      );
    }

    const data = await sefariaResponse.json();

    // Sefaria answers some bad refs with HTTP 200 and no verses instead of a
    // non-2xx status. Treat that as a failure so the client surfaces it, and
    // DON'T cache it — caching an empty/error body would poison the shared
    // sefaria_cache for every later reader. Two distinct cases, two statuses:
    //
    //  - Sefaria returns an explicit { error } (e.g. "Genesis ends at Chapter
    //    50.") → the reference genuinely doesn't exist → 404 Not Found. The
    //    comboboxes keep the UI from ever producing this; it only arises from a
    //    malformed or non-UI request.
    //  - 200 with no error but empty/missing `he` → an anomalous or transient
    //    upstream response for an otherwise valid ref. This function is a
    //    gateway to Sefaria, so that's a 502 Bad Gateway (not 500 — our
    //    function worked; it caught the bad body).
    if (isEmptySefariaPassage(data)) {
      const sefariaError =
        typeof (data as { error?: unknown })?.error === "string"
          ? (data as { error: string }).error
          : null;

      if (sefariaError) {
        console.error(`Sefaria has no such passage ${normalizedRef}: ${sefariaError}`);
        return new Response(
          JSON.stringify({
            error: `No passage found for ${normalizedRef}`,
            reference: normalizedRef,
            details: sefariaError,
          }),
          {
            status: 404,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
            },
          }
        );
      }

      console.error(`Sefaria returned an empty passage for ${normalizedRef} (200, no Hebrew text)`);
      return new Response(
        JSON.stringify({
          error: `Sefaria returned no usable passage for ${normalizedRef}`,
          reference: normalizedRef,
          details: "no Hebrew text returned",
        }),
        {
          status: 502,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/json",
          },
        }
      );
    }

    console.log(`Successfully fetched ${normalizedRef}`);

    const { error: insertError } = await supabase
      .from("sefaria_cache")
      .insert({
        reference: normalizedRef,
        content: data,
        cached_at: new Date().toISOString(),
        last_accessed: new Date().toISOString(),
        access_count: 1,
      });

    if (insertError) {
      console.error(`Failed to cache ${normalizedRef}:`, insertError);
    } else {
      console.log(`Cached ${normalizedRef}`);
    }

    return new Response(JSON.stringify(data), {
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
        "X-Cache": "MISS",
      },
    });
  } catch (error) {
    console.error("Edge function error:", error);
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : "An unexpected error occurred" }),
      {
        status: 500,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
        },
      }
    );
  }
});