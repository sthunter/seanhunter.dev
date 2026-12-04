# seanhunter.dev — Maintenance & Content Guide

Static personal site built in raw HTML, CSS, and vanilla JS. Zero build step, zero runtime dependencies.

## Principles for Edits
- **Show, don't state.** Keep copy calm, understated, and outcome-focused. Do not add self-congratulatory copy about craft, minimalism, or zero dependencies to visible UI.
- **No build step or dependencies.** Ship every file as written. Keep View Source cleanly indented.
- **Preserve relative paths** (`assets/...` in `index.html`, `../assets/...` in `projects/index.html`, `links/index.html`, and `about/index.html`) so the site works at `/` or any subpath.

## Content Regions (Exact Markers)

| Region | File | Markers | Notes |
| --- | --- | --- | --- |
| Home intro | `index.html` | `<!-- @content:intro:start -->` … `<!-- @content:intro:end -->` | Heading, bio copy, social links |
| Featured projects | `index.html` | `<!-- @content:projects-featured:start -->` … `<!-- @content:projects-featured:end -->` | Keep top 3–4 highlights; uses `<h3>` for project names |
| All projects | `projects/index.html` | `<!-- @content:projects-all:start -->` … `<!-- @content:projects-all:end -->` | Filterable list; uses `<h2>` and `filter-item` + `data-cat` |
| Smaller work | `projects/index.html` | `<!-- @content:projects-smaller:start -->` … `<!-- @content:projects-smaller:end -->` | Compact link rows for utilities/repos |
| Featured links | `index.html` | `<!-- @content:links-featured:start -->` … `<!-- @content:links-featured:end -->` | Keep top 4–5 highlights |
| All links | `links/index.html` | `<!-- @content:links-all:start -->` … `<!-- @content:links-all:end -->` | Filterable list; uses `filter-item` + `data-cat` |
| About | `about/index.html` | `<!-- @content:about:start -->` … `<!-- @content:about:end -->` | Brief personal bio & sensibilities |

## Filter Taxonomies (Must Match `assets/site.css` `:has()` Rules)
- **Projects (`projects/index.html`)**: `data-cat` takes one or more space-separated tokens from: `ai`, `platforms`, `tools`, `web`.
- **Links (`links/index.html`)**: `data-cat` takes a single value from: `systems`, `design`, `essays`, `tools`.
- If you add a new category, add a matching radio input + label in `.segmented` AND a matching `:has(#id:checked)` rule in `assets/site.css`.

## Canonical Snippets

### Project item (`projects/index.html` — use `<h3>` and omit `filter-item`/`data-cat` in `index.html`)
```html
<li class="glide-item filter-item" data-cat="ai platforms">
  <article class="project-row">
    <div class="project-head">
      <div class="project-name-wrap">
        <!-- Include .live-dot only for active/shipping projects -->
        <span class="live-dot" aria-hidden="true"></span>
        <h2 class="project-name">Project Name</h2>
      </div>
      <div class="project-actions">
        <a href="https://project.example/" target="_blank" rel="noopener">Website <span class="arrow" aria-hidden="true">↗</span></a>
        <a href="https://github.com/sthunter/repo" target="_blank" rel="noopener">GitHub <span class="arrow" aria-hidden="true">↗</span></a>
      </div>
    </div>

    <p class="project-desc">One concise, outcome-focused sentence.</p>

    <div class="project-foot">
      <div class="meta-tags">
        <span>Domain</span>
        <span>Stack</span>
        <span>2026</span>
      </div>
    </div>

    <!-- Optional collapsible technical note -->
    <details class="note-drawer">
      <summary>Note</summary>
      <p class="note-body">Brief architectural detail or constraint worth noting.</p>
    </details>
  </article>
</li>
```

### Link / Smaller work item (`links/index.html` — omit `filter-item`/`data-cat` in `index.html` or `projects-smaller`)
```html
<li class="glide-item filter-item" data-cat="systems">
  <a class="link-row" href="https://example.com/" target="_blank" rel="noopener">
    <span class="link-title">Title <span class="link-by">— Author</span></span>
    <span class="link-domain">example.com ↗</span>
    <span class="link-note">One crisp, understated sentence on why it's worth keeping.</span>
  </a>
</li>
```
