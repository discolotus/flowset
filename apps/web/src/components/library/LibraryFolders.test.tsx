import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "../../lib/api";
import { readFavoriteFolders, writeFavoriteFolders } from "../../lib/favoriteFolders";
import type { LocalLibraryBrowseResponse } from "../../lib/types";
import { LibraryFolders } from "./LibraryFolders";

const rootId = "favorite-tree-test";
const favorite = { name: "Jazz", path: "Jazz" };
const child = { name: "Live", path: "Jazz/Live" };
const leaf = { name: "Quartets", path: "Jazz/Live/Quartets" };
const root: LocalLibraryBrowseResponse = {
  root_id: rootId,
  root_name: "Music",
  current_path: "",
  current_name: "Music",
  folders: [favorite],
};

beforeEach(() => {
  const values = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("browses nested favorite folders independently of the main tree without loading tracks until opened", async () => {
  writeFavoriteFolders(window.localStorage, rootId, [favorite]);
  const browse = vi.spyOn(api, "browseLocalLibrary").mockImplementation(async (path) => ({
    ...root,
    current_path: path ?? "",
    current_name: path === favorite.path ? favorite.name : child.name,
    folders: path === favorite.path ? [child] : [leaf],
  }));
  const open = vi.fn();
  const user = userEvent.setup();
  render(<LibraryFolders root={root} current={null} onOpen={open} onError={vi.fn()} loaded={[]} selected={new Set()} onToggle={vi.fn()} onAll={vi.fn()} />);

  const favorites = within(await screen.findByRole("navigation", { name: "Favorite music folders" }));
  const folders = within(screen.getByRole("navigation", { name: "Expandable music folders" }));
  await user.click(favorites.getByRole("button", { name: "Expand Jazz" }));
  const expansion = await favorites.findByRole("button", { name: "Expand Live" });
  expect(folders.getByRole("button", { name: "Expand Jazz" }).getAttribute("aria-expanded")).toBe("false");
  expect(open).not.toHaveBeenCalled();
  expansion.focus();
  await user.keyboard("{ArrowRight}");
  await user.click(await favorites.findByRole("button", { name: "Quartets" }));
  expect(open).toHaveBeenCalledWith(leaf);
  expect(browse.mock.calls).toEqual([[favorite.path], [child.path]]);

  await user.click(favorites.getByRole("button", { name: "Collapse Jazz" }));
  expect(favorites.queryByRole("button", { name: "Quartets" })).toBeNull();
  await user.click(favorites.getByRole("button", { name: "Expand Jazz" }));
  expect(await favorites.findByRole("button", { name: "Quartets" })).toBeTruthy();
  expect(browse).toHaveBeenCalledTimes(2);
  await user.click(favorites.getByRole("button", { name: "Remove favorite Jazz" }));
  expect(screen.queryByRole("navigation", { name: "Favorite music folders" })).toBeNull();
  expect(readFavoriteFolders(window.localStorage, rootId)).toEqual([]);
});
