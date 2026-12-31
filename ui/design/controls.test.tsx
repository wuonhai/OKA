import { setColorScheme } from "nsh";
import { describe, expect, open, test } from "nsh/test";
import { feedback, focusRing } from "./motion";

describe("focusRing and feedback", () => {
  test("feedback includes box-shadow in transitionProperty", () => {
    const style = feedback();
    expect(style.transitionProperty).toContain("box-shadow");
    expect(style.transitionProperty).toContain("background-color");
    expect(style.transitionProperty).toContain("scale");
    expect(style.transitionTimingFunction).toBe("cubic-bezier(.4,0,.2,1)");
  });

  test("focusRing uses theme-aware high-contrast ring and surface halo colors", () => {
    setColorScheme("light");
    const light = focusRing();
    expect(light.boxShadow).toBe("0 0 0 2px #fcfcfc, 0 0 0 4px #0564c9");

    const lightInset = focusRing({ inset: true });
    expect(lightInset.boxShadow).toBe("inset 0 0 0 2px #0564c9, inset 0 0 0 4px #fcfcfc");

    setColorScheme("dark");
    const dark = focusRing();
    expect(dark.boxShadow).toBe("0 0 0 2px #181819, 0 0 0 4px #0074e8");

    const darkInset = focusRing({ inset: true });
    expect(darkInset.boxShadow).toBe("inset 0 0 0 2px #0074e8, inset 0 0 0 4px #181819");

    setColorScheme("system");
  });
});

describe("Pressable and shared controls integration", () => {
  test("Pressable forwards role, accessibilityLabel, children, and onPress in App", async () => {
    const app = await open("../App.tsx", {
      width: 1280,
      height: 840,
      reducedMotion: true,
      network: {},
    });
    await app.waitFor("id:dynamic-island");

    // DynamicIsland compact header uses Pressable and renders its children
    expect(app.shows("id:dynamic-island")).toBe(true);
    await app.press("id:dynamic-island");
    await app.waitFor("收起详情");

    // Dismiss via Escape and verify navigation Pressable items work
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("收起详情"));

    // Navigation Pressable + ActionRow open Settings and render Pressable nav items
    await app.press("更多");
    await app.press("设置");
    await app.waitFor("id:settings-nav");
    expect(app.shows("通用")).toBe(true);
  });
});
