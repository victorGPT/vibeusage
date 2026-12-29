import "@testing-library/jest-dom/vitest";

// Newer Node versions define their own localStorage, which is undefined without a file and keeps
// Vitest from installing jsdom's. Tests with a page always get jsdom's, whatever Node runs them.
const page = (globalThis as any).jsdom?.window;
if (page) {
  for (const name of ["localStorage", "sessionStorage", "Storage"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: page[name] });
  }
}
