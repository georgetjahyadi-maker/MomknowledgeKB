import { createRequire } from "node:module";

const req = createRequire(import.meta.url);
const Module = req("module") as { _load: (...args: unknown[]) => unknown };
const originalLoad = Module._load;

Module._load = function sharpShim(request: unknown, ...rest: unknown[]) {
  if (request === "sharp") {
    return {};
  }
  return originalLoad.call(this, request, ...rest);
};
