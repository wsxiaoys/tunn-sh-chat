import { describe, expect, it } from "bun:test";
import {
  buildHashPaneRoute,
  isHashRoute,
  parseRouteFromLocation,
} from "../web/src/App.tsx";
import { BoundedLruCache, MAX_PANE_CACHE_SIZE } from "../web/src/pane-cache.ts";

describe("parseRouteFromLocation", () => {
  it("parses hash pane route with search embed and hash theme", () => {
    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "?embed=1",
        hash: "#/pane/t177?theme=dark",
      }),
    ).toEqual({
      paneId: "t177",
      embed: true,
      themeParam: "dark",
      palette: {},
    });
  });

  it("parses optional 6-hex palette params from hash and falls back to search", () => {
    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "?embed=1&bg=111111&dim=999999",
        hash: "#/pane/t177?theme=dark&bg=1E1E2E&panel=181825&raised=313244&line=45475a&fg=CDD6F4",
      }),
    ).toEqual({
      paneId: "t177",
      embed: true,
      themeParam: "dark",
      palette: {
        bg: "#1e1e2e",
        panel: "#181825",
        raised: "#313244",
        line: "#45475a",
        fg: "#cdd6f4",
        dim: "#999999",
      },
    });
  });

  it("decodes URI-encoded hash pane ids including spaces and slashes", () => {
    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "?embed=1",
        hash: "#/pane/my%20pane%2F1?theme=light",
      }),
    ).toEqual({
      paneId: "my pane/1",
      embed: true,
      themeParam: "light",
      palette: {},
    });
  });

  it("lets hash query params override search query params", () => {
    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "?embed=1&theme=dark",
        hash: "#/pane/t1?theme=light",
      }),
    ).toEqual({
      paneId: "t1",
      embed: true,
      themeParam: "light",
      palette: {},
    });

    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "",
        hash: "#/pane/t2?embed=1&theme=dark",
      }),
    ).toEqual({
      paneId: "t2",
      embed: true,
      themeParam: "dark",
      palette: {},
    });

    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "?embed=1&theme=dark",
        hash: "#/pane/t3?embed=0",
      }),
    ).toEqual({
      paneId: "t3",
      embed: false,
      themeParam: "dark",
      palette: {},
    });
  });

  it("falls back to search theme when hash theme is absent or invalid", () => {
    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "?embed=true&theme=dark",
        hash: "#/pane/t1?theme=sepia",
      }),
    ).toEqual({
      paneId: "t1",
      embed: true,
      themeParam: "dark",
      palette: {},
    });

    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "",
        hash: "#/pane/t1?theme=invalid",
      }),
    ).toEqual({
      paneId: "t1",
      embed: false,
      themeParam: null,
      palette: {},
    });
  });

  it("preserves 100% backward compatibility with legacy path routes", () => {
    expect(
      parseRouteFromLocation({
        pathname: "/pane/t9g",
        search: "?embed=1&theme=dark",
        hash: "",
      }),
    ).toEqual({
      paneId: "t9g",
      embed: true,
      themeParam: "dark",
      palette: {},
    });

    expect(
      parseRouteFromLocation({
        pathname: "/pane/t9g",
        search: "",
        hash: "",
      }),
    ).toEqual({
      paneId: "t9g",
      embed: false,
      themeParam: null,
      palette: {},
    });

    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "",
        hash: "",
      }),
    ).toEqual({
      paneId: null,
      embed: false,
      themeParam: null,
      palette: {},
    });

    expect(
      parseRouteFromLocation({
        pathname: "/pane/my%20pane%2F2",
        search: "?embed=true&theme=light",
        hash: "#anchor-section",
      }),
    ).toEqual({
      paneId: "my pane/2",
      embed: true,
      themeParam: "light",
      palette: {},
    });
  });

  it("handles malformed percent-escapes, empty segments, and hash overriding path pane", () => {
    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "?embed=1",
        hash: "#/pane/%E0%A4%A?theme=dark",
      }),
    ).toEqual({
      paneId: "%E0%A4%A",
      embed: true,
      themeParam: "dark",
      palette: {},
    });

    expect(
      parseRouteFromLocation({
        pathname: "/pane/%ZZ",
        search: "",
        hash: "",
      }),
    ).toEqual({
      paneId: "%ZZ",
      embed: false,
      themeParam: null,
      palette: {},
    });

    expect(
      parseRouteFromLocation({
        pathname: "/pane/old-pane",
        search: "?theme=dark",
        hash: "#/pane/new-pane?theme=light",
      }),
    ).toEqual({
      paneId: "new-pane",
      embed: false,
      themeParam: "light",
      palette: {},
    });

    expect(
      parseRouteFromLocation({
        pathname: "/",
        search: "",
        hash: "#/pane/",
      }),
    ).toEqual({
      paneId: null,
      embed: false,
      themeParam: null,
      palette: {},
    });
  });
});

describe("isHashRoute & buildHashPaneRoute", () => {
  it("distinguishes SPA hash routes from ordinary fragments", () => {
    expect(isHashRoute("#/pane/t1?theme=dark")).toBe(true);
    expect(isHashRoute("#/pane/t1")).toBe(true);
    expect(isHashRoute("#/?theme=light")).toBe(true);
    expect(isHashRoute("#/")).toBe(true);
    expect(isHashRoute("")).toBe(false);
    expect(isHashRoute("#")).toBe(false);
    expect(isHashRoute("#heading-1")).toBe(false);
  });

  it("builds encoded hash pane routes while preserving existing hash query including palette params", () => {
    expect(buildHashPaneRoute("t2", "#/pane/t1?theme=dark")).toBe("#/pane/t2?theme=dark");
    expect(
      buildHashPaneRoute("t2", "#/pane/t1?theme=dark&bg=1e1e2e&fg=cdd6f4"),
    ).toBe("#/pane/t2?theme=dark&bg=1e1e2e&fg=cdd6f4");
    expect(buildHashPaneRoute("my pane/1", "#/pane/t1?embed=1&theme=light")).toBe(
      "#/pane/my%20pane%2F1?embed=1&theme=light",
    );
    expect(buildHashPaneRoute("t2", "#/pane/t1")).toBe("#/pane/t2");
    expect(buildHashPaneRoute("t2", "")).toBe("#/pane/t2");
  });
});

describe("BoundedLruCache", () => {
  it("enforces max capacity (default 16) and evicts least-recently-used entries", () => {
    expect(MAX_PANE_CACHE_SIZE).toBe(16);
    const cache = new BoundedLruCache<string, number>();

    for (let i = 1; i <= 20; i++) {
      cache.set(`p${i}`, i);
    }

    expect(cache.size).toBe(16);
    expect(cache.has("p1")).toBe(false);
    expect(cache.has("p4")).toBe(false);
    expect(cache.has("p5")).toBe(true);
    expect(cache.peek("p20")).toBe(20);
  });

  it("promotes entries on get/set but keeps peek non-mutating", () => {
    const cache = new BoundedLruCache<string, string>(3);
    cache.set("a", "A");
    cache.set("b", "B");
    cache.set("c", "C");

    // Touch "a" via get -> order becomes [b, c, a]
    expect(cache.get("a")).toBe("A");
    // Peek "b" -> must NOT promote "b"
    expect(cache.peek("b")).toBe("B");

    // Adding "d" evicts "b"
    cache.set("d", "D");
    expect([...cache.keys()]).toEqual(["c", "a", "d"]);

    // Updating "c" promotes it -> order becomes [a, d, c]
    cache.set("c", "C2");
    expect([...cache.keys()]).toEqual(["a", "d", "c"]);
    expect(cache.peek("c")).toBe("C2");

    // Adding "e" evicts "a"
    cache.set("e", "E");
    expect([...cache.keys()]).toEqual(["d", "c", "e"]);

    // Delete & clear work cleanly
    expect(cache.delete("c")).toBe(true);
    expect(cache.size).toBe(2);
    cache.clear();
    expect(cache.size).toBe(0);
  });
});
