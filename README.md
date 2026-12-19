# AsciiDoc Visual Editor

A VS Code extension for editing `.adoc` files as simple boxes. The AsciiDoc source is written for you as you type, and can be exported to PDF.

## Install

```sh
npm install
npm run package
code --install-extension asciidoc-visual-editor-0.3.0.vsix
```

Or open this folder in VS Code and press **F5** to try it without installing.

PDF preview and export use Chrome, Chromium or Edge, whichever is installed.

## Use

Open any `.adoc` file, or run **AsciiDoc Visual: New Document** from the Command Palette.

| To | Do this |
|---|---|
| Start a new box | Type in the last box and another appears beneath it, or press Enter |
| Add a box between two others | Hover over the gap between them, or above the first one, and click the **+** on the left |
| Break a line inside a box | Shift+Enter |
| Make a heading | Pick a style on the left of the toolbar |
| Bold, italic | Toolbar, or Ctrl+B / Ctrl+I |
| Change font size | Select text and pick a size. With nothing selected, it applies to the whole box. The size box shows the size at the cursor |
| Align left, center or right | Toolbar. Applies to the whole box or list, or to the current cell in a table |
| Nest a list item | Tab / Shift+Tab |
| Leave a list | Enter on an empty item |
| Move between table cells | Tab. In the last cell, it adds a row |
| Move or delete a box | Hover over it and use the buttons to its right |
| Preview the PDF | **Preview** opens it beside the editor. It updates shortly after you stop typing |
| See the AsciiDoc | **Source** opens it beside the visual editor, and both stay in sync |

Links, images, code blocks and other markup without a button are shown as source and kept exactly as written. Boxes you don't edit are not reformatted.

## Font sizes

AsciiDoc has no font size syntax, so sizes are saved as roles: `[.size-18]#text#`. This extension's PDF export understands them. Other AsciiDoc tools show the text at normal size unless you add a matching style, such as `.size-18 { font-size: 18pt }`.

## Alignment

Alignment is standard AsciiDoc: `[.text-center]` above a box, and `^` or `>` on table cells and columns. One difference to know about: for a heading, Asciidoctor's own HTML styles align the whole section, while this extension aligns only the heading.

## Settings

- `asciidocVisual.pdf.pageSize`: Letter, A4 or Legal
- `asciidocVisual.pdf.pageNumbers`: page numbers on or off
- `asciidocVisual.pdf.browserPath`: browser to use, if it isn't found automatically

To open `.adoc` files as text by default, and to keep Git diffs as text:

```json
"workbench.editorAssociations": { "*.adoc": "default", "{git}:/**/*.adoc": "default" }
```

Use only the second entry to keep the visual editor as the default.

## PDF viewer

The preview uses PDF.js (Apache 2.0), stored in `media/pdfjs`. After updating `pdfjs-dist`, run `npm run vendor` to copy the new version in.

## Tests

- `npm test`: converter (checked against Asciidoctor with random input) and editor (in headless Chrome)
- `npm run test:vscode`: the extension in a real, separate VS Code
