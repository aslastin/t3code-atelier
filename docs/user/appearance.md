# Appearance and themes

Customize T3 Code's theme, light/dark appearance, math rendering, motion, and custom CSS. Appearance settings are saved per device or browser.

## Switch themes and appearance

- **Web and desktop**: Open **Settings → Appearance** to choose a theme and light, dark, or system mode. Select the light or dark preview on a theme card to pair different themes with each mode.
  - Open theme picker from anywhere: `Cmd+Option+A` (macOS) or `Ctrl+Alt+A` (Windows/Linux), or **Change theme** in the command palette.
  - Cycle System / Light / Dark: `Cmd+Option+Shift+A` (macOS) or `Ctrl+Alt+Shift+A` (Windows/Linux), or **Change appearance** in the command palette.
- **Mobile**: Open **Settings → Appearance**. Mobile uses its own themes and text/code/terminal preferences and does not follow environment themes.
  - On Android 12+, **Material You** pulls colors from your wallpaper (configurable separately for light and dark), and **Material You Layout** controls Material You shapes and spacing independently of the theme.

To replace the desktop interface with your own build or try live edits, see [Custom frontends on desktop](./custom-frontends.md).

## Composer context

Git-backed projects show branch and worktree controls below the composer before the first message. Turn on **Settings → Appearance → Composer context** (web and desktop) to keep those controls visible after the thread starts.

## Math

Turn on **Settings → Appearance → Render math** (per device) to render LaTeX in agent replies and Markdown previews on web, desktop, and mobile.

- Supports `$…$`, `$$…$$`, `\(…\)`, `\[…\]`, and fenced `math` blocks outside of code.
- Currency like `$5 and $10` stays plain text; use `\$` to escape other literal dollar signs.
- Copying a formula or exporting a table preserves the raw TeX. The composer and sent prompts do not typeset math.

## Motion

Sidebars, the right panel, and the terminal drawer open immediately by default. Adjust **Settings → Appearance → Panel animations** (0–400 ms) to enable transitions, unless OS reduced motion is enabled.

## Custom themes

On web and desktop, choose **Create theme** in **Settings → Appearance** to edit a palette, import a T3 Code or VS Code theme, or export your theme as JSON. An imported VS Code theme also colors code with its syntax colors.

### Custom CSS

Open **Custom CSS** in the theme editor for styling beyond palette colors. Custom CSS is saved with the theme and included in exports.

- Use `.dark` or `:root:not(.dark)` to target one appearance.
- Target `data-slot` and other `data-` attributes (such as `[data-chat-header]` or `[data-slot="button"]`) rather than class names, which change between releases.
- External resource loading (`@import`, `image-set()`, and non-`data:`/`#id` `url()`) is blocked for security. Use a [background image](#background-image) for full-size images.
- **Recovery**: If custom CSS hides something you need, run `t3 theme set t3-chat` on the server or press `Cmd+Option+A` / `Ctrl+Alt+A` to switch themes.

### Ask an agent

An agent running on the same machine as the server in **Full access** mode can restyle T3 Code for you (for example, "give T3 Code a solarized theme"). It publishes an [environment theme](#environment-themes) and switches connected web and desktop clients to it. Ask the agent to switch back to a built-in theme to undo.

## Environment themes

Environment themes come from the server serving your web app or the desktop app's local environment (or local [background service](./background-service.md) when the built-in local environment is off). Hosted `app.t3.codes` and remote connections do not apply them.

Select a published theme in **Settings → Appearance** to track server updates, or **Duplicate** it for an independent editable copy.

Manage the server default from the CLI:

```bash
t3 theme set nightfall   # Set default and switch connected/reconnecting clients once
t3 theme clear           # Remove the default without changing current client themes
t3 theme show            # List the default and all published themes
```

### Publish a theme

Save an exported theme JSON into `~/.t3/userdata/themes/` on the server (or `themes/` under your custom state directory). The filename sets the theme ID (e.g. `nightfall.json` → `t3 theme set nightfall`). Avoid reserved IDs (`system`, `light`, `dark`, or built-in theme IDs).

You can also use a minimal palette format—T3 Code generates the remaining tokens:

```json
{
  "name": "Nightfall",
  "appearance": "dark",
  "canvas": "#1a1b26",
  "accent": "#7aa2f7",
  "colors": {
    "terminalSelection": "#292e42",
    "error": "#f7768e"
  }
}
```

Include an optional `css` string for [custom CSS](#custom-css). Write updates atomically (temp file + rename) so clients never read a partial file.

### Background image

Place a JPEG, PNG, or WebP file (up to 16 MB) next to a published theme file with the same base name (e.g. `nightfall.jpg` beside `nightfall.json`), or ask an agent to set one. Reference it in the theme's CSS:

```css
[data-workspace-area="conversation"] {
  background: var(--theme-background-image) center / cover no-repeat;
}
```

Delete the image file to remove it.

## Link icons

Links in messages and in the composer show the site's icon.
For a site the icon service does not know, such as a host behind a VPN or a login, add your own in **Settings → Appearance → Link icons** (web and desktop).

- **Add icon** takes one image and a list of sites and pages.
  For the image, drop it, paste it with ⌘V after "Copy image" in a browser, or choose a PNG, SVG, ICO, WebP or GIF file up to 256 KB.
  Paste several links at once to fill several lines.
- `example.com` covers that host only, `*.example.com` covers its subdomains but not `example.com`, and `example.com/x` covers `/x` and the pages under it, but not `/xyz`.
- In a path, `*` stands for exactly one whole part: `github.com/*/issues` covers `github.com/t3/issues` and the pages under it, but not `github.com/issues` or `github.com/t3/code/issues`.
  `example.com/*` covers every page of the site but not `example.com` itself.
  `*` cannot be part of a word (`a*`), and in the host it works only at the start (`*.example.com`).
- A site or page belongs to one icon only: adding it to a second icon is refused with the icon that has it.
- **Edit** changes the image for all the icon's sites and pages, and removes a site with ×.
  An icon keeps at least one site; **Delete** removes the icon.
- Your icon replaces the built-in GitHub and plugin icons for the links it covers.
- **Check a link** shows the icon a link gets, the site or page that matched, and the less specific ones that also match.

When several sites or pages cover a link, the most specific one wins, whatever the order of the list:

1. An exact host beats `*.host`, and a longer `*.` host beats a shorter one.
2. A path with more parts beats a shorter one: `example.com/*/b` beats `example.com/a` for `example.com/a/b`.
3. For paths with the same number of parts, compare them left to right: a literal part beats `*`, so `example.com/a/*` beats `example.com/*/b`.

Icons belong to an environment: links in a thread use the icons of the thread's environment, on every device connected to it.
With several environments, set the icons in each, or pick **All environments** in the settings scope to change every connected one.

### Share a set of icons

**Export** downloads `link-icons.zip` with the icons of the environment the list shows.
**Import** takes such an archive, or a folder, and shows every icon with its sites before anything is saved.

- Import only adds icons and never deletes the ones the set lacks.
  For a site or page that already belongs to an icon, choose **Keep existing** (the default) to leave it there, or **Replace existing** to move it to the imported icon.
  An icon that loses all its sites this way is deleted.
- An icon is skipped, with its reason, when its image is too large or damaged, none of its sites is valid, or its file is missing or outside the set.
  A single site that is not valid, or that an earlier icon of the set has, is left out of the icon.
- In **All environments**, the import saves to every connected environment, and each one keeps or replaces its own sites.

### Set format

A set is a `.zip` archive or a folder that holds images and, optionally, a `manifest.json`.
To build one by hand, start from an exported set and edit it.

```text
link-icons/
├── manifest.json
├── site.svg
├── subdomains.png
└── pages/
    └── x.svg
```

```json
{
  "version": 1,
  "rules": [
    { "match": ["example.com", "other.org/x"], "file": "site.svg" },
    { "match": "*.example.com", "file": "subdomains.png" },
    { "match": ["example.com/x", "github.com/*/issues"], "file": "pages/x.svg" }
  ]
}
```

- `version` must be `1`.
- Each rule is one icon, with a `match` and a `file`.
  `match` is a site or page, or a list of up to 100 of them, written the same way as in **Add icon**: `example.com`, `*.example.com`, `example.com/x` or `github.com/*/issues`.
  A full link such as `https://example.com/x?tab=1` also works and keeps only the host and the path.
  Export writes `match` as a list.
- `file` is a path relative to the folder that holds `manifest.json`, with `/` between folders.
  The image type comes from the file's content, so the name does not matter.
- When two rules name the same site or page, the first one in the list keeps it and the later one goes without it.
- A file is outside the set, and its rule is skipped, when its path is absolute, contains `..`, or is a symbolic link.
  Files whose names start with a dot, and the `__MACOSX` folder that macOS adds to archives, are not part of the set.

The set's root is the folder that holds `manifest.json`, so the archive may wrap the set in a folder of its own.
If the archive holds several manifests, the one closest to the top is used, and nothing outside its folder is read.

Without a manifest, each PNG, SVG, ICO, WebP or GIF file becomes a rule for the host in its name, in any folder: `github.com.png` covers `github.com`.
Such a rule covers the host only.
Wildcards and paths need a manifest: an exported `_.example.com.png` means `*.example.com` only together with the export's manifest.

Each image is held to the same limits as in **Add icon**: PNG, SVG, ICO, WebP or GIF, up to 256 KB.
A set holds at most 1,000 files and folders and 64 MB unpacked, and `manifest.json` at most 1,000 rules and 1 MB.
A set past these limits is refused as a whole, and so is an encrypted archive, a manifest that is not valid JSON in this format, or an archive where two files have the same path.
