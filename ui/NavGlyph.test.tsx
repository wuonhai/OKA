import { expect, open, test, type LayoutTreeNode } from "nsh/test";

// A static image can look identical in a settled screenshot, but cannot draw
// the rail's strokes. Check the drawing surface inside each stable hit target.
function glyphIn(nodes: LayoutTreeNode[], id: string, inside = false): boolean {
  return nodes.some((node) => (inside && node.type === "canvas") ||
    glyphIn(node.children, id, inside || node.testID === id));
}

test("底栏和聊天抽屉的四个图标使用画布，悬停和切换不改变按钮热区", async () => {
  const app = await open("./App.tsx", { network: {}, width: 366, height: 732, platform: "windows", clock: {} });
  const hoverIcons = async (prefix: string) => {
    for (const name of ["chat", "search", "goals", "library"]) {
      const id = prefix + "-" + name;
      const button = "id:" + id;
      const before = app.layout(button);
      expect(glyphIn(app.layoutTree(), id)).toBe(true);
      await app.hover(button);
      expect(app.layout(button)).toEqual(before);
    }
  };
  const chat = app.layout("id:bottom-chat");
  await hoverIcons("bottom");
  await app.press("id:bottom-goals");
  expect(app.accessibility("id:bottom-goals")?.selected).toBe(true);
  expect(app.shows("聊天列表")).toBe(false);
  await app.longPress("id:bottom-chat");
  await hoverIcons("drawer");
  await app.press("id:drawer-chat");
  expect(app.accessibility("id:bottom-chat")?.selected).toBe(true);
  expect(app.layout("id:bottom-chat")).toEqual(chat);
}, 30000);

test("触摸且减弱动态效果时仍可以切换底栏及抽屉的选中状态", async () => {
  const app = await open("./App.tsx", { network: {}, width: 390, height: 844, reducedMotion: true });
  await app.press("id:bottom-goals");
  expect(app.shows("聊天列表")).toBe(false);
  await app.longPress("id:bottom-chat");
  expect(app.accessibility("id:drawer-goals")?.selected).toBe(true);
  await app.press("id:drawer-chat");
  expect(app.accessibility("id:bottom-goals")?.selected).toBe(false);
  expect(app.accessibility("id:bottom-chat")?.selected).toBe(true);
});
