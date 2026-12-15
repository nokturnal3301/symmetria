import { compileQuery } from "./compile-query";

// One worker per preview, including in VS Code. No Node.js or database driver.
self.onmessage = ({ data: source }: MessageEvent<string>) => {
  try {
    self.postMessage(compileQuery(source));
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
