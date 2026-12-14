import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BibleInput } from "./BibleInput";

const createDefaultProps = () => ({
  selectedBook: "",
  selectedChapter: 1,
  loadingBible: false,
  setSelectedBook: vi.fn(),
  setSelectedChapter: vi.fn(),
  setShowBibleInput: vi.fn(),
  loadFromBible: vi.fn(),
});

describe("BibleInput", () => {
  it("renders the book combobox trigger", () => {
    render(<BibleInput {...createDefaultProps()} />);
    const bookTrigger = screen.getByRole("combobox", { name: "Select book" });
    expect(bookTrigger).toBeInTheDocument();
    // Empty state shows the search placeholder on the trigger.
    expect(bookTrigger).toHaveTextContent("Search books");
  });

  it("disables the chapter combobox until a book is selected", () => {
    render(<BibleInput {...createDefaultProps()} />);
    const chapterTrigger = screen.getByRole("combobox", { name: "Select chapter" });
    expect(chapterTrigger).toBeDisabled();
    expect(chapterTrigger).toHaveTextContent("Select a book first");
  });

  it("enables the chapter combobox once a book is selected", () => {
    render(<BibleInput {...createDefaultProps()} selectedBook="Genesis" selectedChapter={3} />);
    const chapterTrigger = screen.getByRole("combobox", { name: "Select chapter" });
    expect(chapterTrigger).toBeEnabled();
    // Shows the current chapter.
    expect(chapterTrigger).toHaveTextContent("3");
  });

  it("shows the selected book in the book trigger", () => {
    render(<BibleInput {...createDefaultProps()} selectedBook="Genesis" />);
    const bookTrigger = screen.getByRole("combobox", { name: "Select book" });
    expect(bookTrigger).toHaveTextContent("Genesis");
  });

  it("calls loadFromBible when Load button clicked", async () => {
    const user = userEvent.setup();
    const props = { ...createDefaultProps(), selectedBook: "Genesis", selectedChapter: 1 };
    render(<BibleInput {...props} />);
    await user.click(screen.getByRole("button", { name: /Load/ }));
    expect(props.loadFromBible).toHaveBeenCalled();
  });

  it("disables Load when no book is selected", () => {
    render(<BibleInput {...createDefaultProps()} />);
    expect(screen.getByRole("button", { name: /Load/ })).toBeDisabled();
  });

  it("shows spinner when loading", () => {
    render(<BibleInput {...createDefaultProps()} selectedBook="Genesis" loadingBible={true} />);
    expect(document.querySelector(".animate-spin")).toBeInTheDocument();
  });

  it("renders the error message when error prop is set", () => {
    render(<BibleInput {...createDefaultProps()} error="Failed to load passage" />);
    expect(screen.getByText("Failed to load passage")).toBeInTheDocument();
  });

  it("does not render an error box when error is absent", () => {
    render(<BibleInput {...createDefaultProps()} />);
    expect(screen.queryByText(/Failed to load/)).not.toBeInTheDocument();
  });

  it("calls setShowBibleInput(false) when Cancel clicked", async () => {
    const user = userEvent.setup();
    const props = createDefaultProps();
    render(<BibleInput {...props} />);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(props.setShowBibleInput).toHaveBeenCalledWith(false);
  });

  it("calls setSelectedBook when a book option is picked", async () => {
    const user = userEvent.setup();
    const props = createDefaultProps();
    render(<BibleInput {...props} />);
    await user.click(screen.getByRole("combobox", { name: "Select book" }));
    // cmdk renders all books as options once the popover opens; pick Genesis.
    const option = await screen.findByRole("option", { name: /Genesis/ });
    await user.click(option);
    expect(props.setSelectedBook).toHaveBeenCalledWith("Genesis");
  });

  describe("book prefix filtering", () => {
    const openBookSearch = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(screen.getByRole("combobox", { name: "Select book" }));
      return screen.findByPlaceholderText(/Search books/);
    };

    it("front-anchored prefix: typing 'P' shows Psalms and Proverbs, not Genesis", async () => {
      const user = userEvent.setup();
      render(<BibleInput {...createDefaultProps()} />);
      await user.type(await openBookSearch(user), "P");
      expect(await screen.findByRole("option", { name: /Psalms/ })).toBeInTheDocument();
      expect(screen.getByRole("option", { name: /Proverbs/ })).toBeInTheDocument();
      expect(screen.queryByRole("option", { name: /Genesis/ })).not.toBeInTheDocument();
    });

    it("narrows with more letters: typing 'ps' shows Psalms only", async () => {
      const user = userEvent.setup();
      render(<BibleInput {...createDefaultProps()} />);
      await user.type(await openBookSearch(user), "ps");
      expect(await screen.findByRole("option", { name: /Psalms/ })).toBeInTheDocument();
      expect(screen.queryByRole("option", { name: /Proverbs/ })).not.toBeInTheDocument();
    });

    it("out-of-order letters match nothing: 'sl' does not surface Psalms", async () => {
      const user = userEvent.setup();
      render(<BibleInput {...createDefaultProps()} />);
      await user.type(await openBookSearch(user), "sl");
      expect(screen.queryByRole("option", { name: /Psalms/ })).not.toBeInTheDocument();
      expect(await screen.findByText("No match")).toBeInTheDocument();
    });

    it("numbered books match on their name token: 'sam' shows I and II Samuel", async () => {
      const user = userEvent.setup();
      render(<BibleInput {...createDefaultProps()} />);
      await user.type(await openBookSearch(user), "sam");
      expect(await screen.findByRole("option", { name: /\(I Samuel\)/ })).toBeInTheDocument();
      expect(screen.getByRole("option", { name: /\(II Samuel\)/ })).toBeInTheDocument();
    });
  });
});
