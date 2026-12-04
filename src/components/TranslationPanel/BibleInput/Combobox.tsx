import { useState, type ReactNode } from "react";
import { Check, ChevronsUpDown } from "lucide-react";

import { cn } from "@/lib/utils";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import {
  Command,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from "@/components/ui/command";

export interface ComboboxItem {
  /** The value passed back to onSelect (closure-captured, never cmdk-mangled). */
  value: string;
  /** The string cmdk filters against (and, by default, what it matches typing on). */
  filterValue: string;
  /** Rendered content of the option; its text is the option's accessible name. */
  label: ReactNode;
}

interface ComboboxProps {
  items: ComboboxItem[];
  /** Currently-selected value (marks the checked item). */
  value: string;
  /** Text shown in the trigger when something is selected. */
  selectedLabel?: string;
  /** Trigger text when nothing is selected (greyed, placeholder styling). */
  placeholder: string;
  /** Trigger text when disabled (overrides placeholder/selection). */
  disabledPlaceholder?: string;
  /** CommandInput placeholder — a stable test affordance. */
  searchPlaceholder: string;
  /** CommandEmpty text. */
  emptyText: string;
  /** Accessible name on the trigger button — a stable test affordance. */
  ariaLabel: string;
  disabled?: boolean;
  onSelect: (value: string) => void;
  /** Optional cmdk filter override (used for the chapter prefix filter). */
  filter?: (value: string, search: string, keywords?: string[]) => number;
}

/**
 * The standard shadcn "Combobox" recipe: a form-field-styled trigger whose
 * popover holds a type-to-filter cmdk list. Reused for both the book and chapter
 * pickers in BibleInput. Because the list only offers valid items, an invalid
 * value (a decimal, an out-of-range chapter) is structurally unreachable.
 */
export function Combobox({
  items,
  value,
  selectedLabel,
  placeholder,
  disabledPlaceholder,
  searchPlaceholder,
  emptyText,
  ariaLabel,
  disabled = false,
  onSelect,
  filter,
}: ComboboxProps) {
  const [open, setOpen] = useState(false);

  const hasSelection = Boolean(selectedLabel);
  const triggerText = disabled
    ? (disabledPlaceholder ?? placeholder)
    : hasSelection
      ? selectedLabel
      : placeholder;
  const showAsPlaceholder = disabled || !hasSelection;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-label={ariaLabel}
        disabled={disabled}
        className={cn(
          "flex w-full items-center justify-between gap-2 px-4 py-2 text-left text-sm",
          "border border-gray-300 rounded-lg bg-white",
          "focus:outline-hidden focus:ring-2 focus:ring-purple-500",
          "disabled:opacity-50 disabled:cursor-not-allowed",
          showAsPlaceholder ? "text-gray-400" : "text-gray-900",
        )}
      >
        <span className="truncate">{triggerText}</span>
        <ChevronsUpDown className="w-4 h-4 shrink-0 opacity-50" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[var(--radix-popover-trigger-width)] min-w-[12rem] p-0"
      >
        <Command filter={filter}>
          <CommandInput placeholder={searchPlaceholder} autoFocus />
          <CommandList>
            <CommandEmpty>{emptyText}</CommandEmpty>
            <CommandGroup>
              {items.map((item) => (
                <CommandItem
                  key={item.value}
                  value={item.filterValue}
                  onSelect={() => {
                    onSelect(item.value);
                    setOpen(false);
                  }}
                >
                  <Check
                    className={cn(
                      "mr-2 h-4 w-4 text-purple-600",
                      value === item.value ? "opacity-100" : "opacity-0",
                    )}
                  />
                  {item.label}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
