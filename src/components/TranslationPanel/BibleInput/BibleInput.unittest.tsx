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
});
