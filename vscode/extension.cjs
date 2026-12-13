const vscode = require("vscode");
const { randomBytes } = require("node:crypto");
const { readFile } = require("node:fs/promises");

// No project module is imported by the extension host. The webview gets only
// the explicitly requested snippet and a local copy of the offline compiler.
exports.activate = (context) => {
  let schema = "";
  context.subscriptions.push(
    vscode.commands.registerTextEditorCommand("symmetria.schema", (editor) => {
      schema = editor.document.getText(editor.selection);
      vscode.window.showInformationMessage(
        schema
          ? "Preview schema saved for this window."
          : "Preview schema cleared.",
      );
    }),
    vscode.commands.registerCommand("symmetria.preview", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const selection = editor.document.getText(editor.selection).trim();
      const source = selection
        ? `${schema}\n${/^(?:const|let|import|export)\b/.test(selection) ? selection : `const query = ${selection}`}`
        : editor.document.getText();
      const compiler = await readFile(
        context.asAbsolutePath("dist/compiler.js"),
        "base64",
      );
      const panel = vscode.window.createWebviewPanel(
        "symmetria.sql",
        "Symmetria · PostgreSQL",
        vscode.ViewColumn.Beside,
        {
          enableScripts: true,
          localResourceRoots: [],
        },
      );
      panel.webview.html = preview(compiler, source);
    }),
  );
};

function preview(compiler, source) {
  const nonce = randomBytes(16).toString("hex");
  const input = Buffer.from(source).toString("base64");
  return `<!doctype html><html lang="en"><head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' 'unsafe-eval'; worker-src blob:; style-src 'nonce-${nonce}'">
  <style nonce="${nonce}">body{padding:1rem}pre{white-space:pre-wrap;overflow-wrap:anywhere;color:var(--vscode-editor-foreground);background:var(--vscode-textCodeBlock-background);padding:1rem;line-height:1.6}#error{color:var(--vscode-errorForeground)}</style></head>
  <body><h2>PostgreSQL</h2><p id="error" role="alert"></p><pre id="sql">Compiling…</pre>
  <h2>Parameters</h2><pre id="params"></pre>
  <script nonce="${nonce}">
  const bytes=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
  const url=URL.createObjectURL(new Blob([bytes("${compiler}")],{type:"text/javascript"}));
  const worker=new Worker(url);
  const timeout=setTimeout(()=>finish({error:"Preview stopped after 3 seconds."}),3000);
  function finish(result){
    clearTimeout(timeout);
    worker.terminate();
    URL.revokeObjectURL(url);
    document.getElementById("error").textContent=result.error??"";
    document.getElementById("sql").textContent=result.sql??"";
    document.getElementById("params").textContent=result.parameters??"";
  }
  worker.onmessage=event=>finish(event.data);
  worker.onerror=event=>finish({error:event.message||"Could not load compiler."});
  worker.postMessage(new TextDecoder().decode(bytes("${input}")));
  </script></body></html>`;
}
