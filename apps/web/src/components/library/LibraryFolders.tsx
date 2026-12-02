import { useEffect, useState } from "react";
import {
  CaretRight,
  CaretDown,
  Folder,
  Star,
  Plus,
} from "@phosphor-icons/react";
import { browseLocalLibrary } from "../../lib/api";
import {
  readFavoriteFolders,
  writeFavoriteFolders,
  type FavoriteFolder,
} from "../../lib/favoriteFolders";
import { searchScore } from "../../lib/librarySearch";
import type {
  LocalLibraryBrowseResponse,
  LocalLibraryFolder,
} from "../../lib/types";

const folderBranchKey = (favoriteRoot: string | null, path: string) =>
  JSON.stringify([favoriteRoot, path]);

export function LibraryFolders({
  root,
  current,
  onOpen: openFolder,
  onError,
  loaded,
  onToggle,
  selected,
  onAll,
}: {
  root: LocalLibraryBrowseResponse;
  current: string | null;
  onOpen: (folder: LocalLibraryFolder) => void;
  onError: (message: string) => void;
  loaded: LocalLibraryFolder[];
  onToggle: (path: string) => void;
  selected: Set<string>;
  onAll: (select: boolean) => void;
}) {
  const [nodes, setNodes] = useState<
    Record<string, LocalLibraryBrowseResponse>
  >({ "": root });
  const [expanded, setExpanded] = useState(new Set([folderBranchKey(null, "")]));
  const [busy, setBusy] = useState(new Set<string>());
  const [favorites, setFavorites] = useState<FavoriteFolder[]>([]);
  const [query, setQuery] = useState("");
  const [mobileExpanded, setMobileExpanded] = useState<boolean | null>(null);
  const showMobileSources = mobileExpanded ?? loaded.length === 0;
  function onOpen(folder: LocalLibraryFolder) {
    openFolder(folder);
    setMobileExpanded(false);
  }
  useEffect(() => {
    try {
      setFavorites(
        readFavoriteFolders(window.localStorage, root.root_id ?? ""),
      );
    } catch {
      setFavorites([]);
    }
  }, [root.root_id]);
  async function expand(folder: LocalLibraryFolder, favoriteRoot: string | null) {
    const key = folderBranchKey(favoriteRoot, folder.path);
    if (expanded.has(key)) {
      setExpanded((old) => {
        const next = new Set(old);
        next.delete(key);
        return next;
      });
      return;
    }
    setBusy((old) => new Set(old).add(folder.path));
    try {
      if (!nodes[folder.path]) {
        const result = await browseLocalLibrary(folder.path);
        setNodes((old) => ({ ...old, [folder.path]: result }));
      }
      setExpanded((old) => new Set(old).add(key));
    } catch (e) {
      onError(String(e));
    } finally {
      setBusy((old) => {
        const next = new Set(old);
        next.delete(folder.path);
        return next;
      });
    }
  }
  function favorite(folder: LocalLibraryFolder) {
    const next = favorites.some((f) => f.path === folder.path)
      ? favorites.filter((f) => f.path !== folder.path)
      : [...favorites, folder];
    if (next.length > 30) {
      onError("You can save up to 30 folder shortcuts.");
      return;
    }
    try {
      if (writeFavoriteFolders(window.localStorage, root.root_id ?? "", next))
        setFavorites(next);
      else onError("Favorites could not be saved in this browser.");
    } catch {
      onError("Favorites could not be saved in this browser.");
    }
  }
  const row = (folder: LocalLibraryFolder, depth: number, favoriteRoot: string | null): React.ReactNode => {
    const open = expanded.has(folderBranchKey(favoriteRoot, folder.path));
    const children = nodes[folder.path]?.folders;
    const starred = favorites.some((f) => f.path === folder.path);
    return (
      <li key={folder.path}>
        <div
          className={`desk-folder ${current === folder.path ? "current" : ""}`}
          style={{ paddingLeft: depth * 14 + 6 }}
        >
          <button
            aria-label={`${open ? "Collapse" : "Expand"} ${folder.name}`}
            aria-expanded={open}
            disabled={busy.has(folder.path)}
            onClick={() => void expand(folder, favoriteRoot)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" && !open) {
                e.preventDefault();
                void expand(folder, favoriteRoot);
              }
              if (e.key === "ArrowLeft" && open) {
                e.preventDefault();
                void expand(folder, favoriteRoot);
              }
            }}
          >
            {open ? <CaretDown /> : <CaretRight />}
          </button>
          {loaded.some((f) => f.path === folder.path) && (
            <input
              type="checkbox"
              aria-label={`Include folder ${folder.name}`}
              checked={selected.has(folder.path)}
              onChange={() => onToggle(folder.path)}
            />
          )}
          <button
            className="folder-name"
            onClick={() => onOpen(folder)}
            title={folder.path}
          >
            <Folder />
            <span>{folder.name}</span>
          </button>
          <button
            className="folder-star"
            aria-label={`${favoriteRoot !== null && starred ? "Remove favorite" : "Favorite"} ${folder.name}`}
            aria-pressed={starred}
            onClick={() => favorite(folder)}
          >
            <Star
              weight={starred ? "fill" : "regular"}
            />
          </button>
        </div>
        {busy.has(folder.path) && (
          <p className="desk-muted">Reading folders…</p>
        )}
        {open && children && (
          <ul>
            {children
              .filter((f) => favoriteRoot !== null || !query || searchScore(f.name, query) > 0)
              .map((f) => row(f, depth + 1, favoriteRoot))}
            {!children.length && (
              <li className="desk-muted folder-empty">No subfolders</li>
            )}
          </ul>
        )}
      </li>
    );
  };
  return (
    <aside className="desk-sidebar" aria-label="Library locations" data-mobile-expanded={showMobileSources}>
      <button
        className="desk-mobile-sources-toggle"
        aria-expanded={showMobileSources}
        onClick={() => setMobileExpanded(!showMobileSources)}
      >
        <Folder /> Music sources {loaded.length > 0 && `(${loaded.length})`}
        {showMobileSources ? <CaretDown /> : <CaretRight />}
      </button>
      <div className="desk-side-title">
        <Star /> Favorites
      </div>
      <div className="desk-favorites">
        {favorites.length ? (
          <nav aria-label="Favorite music folders">
            <ul className="desk-tree">
              {favorites.map((folder) => row(folder, 0, folder.path))}
            </ul>
          </nav>
        ) : (
          <p className="desk-muted">Star a folder to keep a shortcut here.</p>
        )}
      </div>
      <div className="desk-side-title">Folders</div>
      <input
        type="search"
        aria-label="Find folders"
        placeholder="Find loaded folders…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <nav aria-label="Expandable music folders">
        <ul className="desk-tree">
          {row({ path: "", name: root.root_name }, 0, null)}
        </ul>
      </nav>
      <div className="desk-side-title">
        Loaded sources <span>{loaded.length}</span>
      </div>
      <div className="desk-source-actions">
        <button disabled={!loaded.length} onClick={() => onAll(true)}>
          Select all
        </button>
        <button disabled={!selected.size} onClick={() => onAll(false)}>
          Clear
        </button>
      </div>
      <ul className="desk-loaded">
        {loaded.map((f) => (
          <li key={f.path}>
            <input
              type="checkbox"
              checked={selected.has(f.path)}
              aria-label={`Select source ${f.name}`}
              onChange={() => onToggle(f.path)}
            />
            <button onClick={() => onOpen(f)}>{f.name}</button>
          </li>
        ))}
      </ul>
      <button
        className="desk-add-source"
        onClick={() => onOpen({ path: "", name: root.root_name })}
      >
        <Plus /> Browse music root
      </button>
      <p className="desk-muted">Source files stay unchanged.</p>
    </aside>
  );
}
