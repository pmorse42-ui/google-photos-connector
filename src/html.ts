export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: Georgia, "Times New Roman", serif; margin: 0; background: #f6f4ef; color: #1c1915; }
    main { max-width: 38rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem; }
    h1 { font-size: 1.75rem; line-height: 1.2; margin-bottom: 0.5rem; }
    p, li { line-height: 1.5; }
    code, .uri { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92rem; word-break: break-all; }
    .uri { display: block; background: #fff; border: 1px solid #d9d3c7; padding: 0.75rem; margin: 0.5rem 0 1rem; }
    form { display: grid; gap: 0.75rem; margin-top: 1rem; }
    input { font: inherit; padding: 0.6rem 0.7rem; border: 1px solid #1c1915; background: #fff; }
    button { font: inherit; padding: 0.7rem 1rem; background: #1c1915; color: #f6f4ef; border: 0; cursor: pointer; }
    .warn { background: #fff4d6; border: 1px solid #e0c36a; padding: 0.75rem 1rem; }
    .error { background: #fde8e4; border: 1px solid #e3b2a8; padding: 0.75rem 1rem; }
    textarea { width: 100%; min-height: 6rem; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    ${body}
  </main>
</body>
</html>`;
}
