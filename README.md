# Nova — a modern starter website

A lightweight, accessible, dependency-free starter website. Just three
files — `index.html`, `styles.css`, and `script.js` — that you can drop into
any static host or extend with your favorite framework.

## Features

- Responsive, mobile-first layout
- Light and dark themes (respects `prefers-color-scheme`, remembers your choice)
- Accessible by default: semantic HTML, skip link, visible focus states, keyboard-friendly mobile menu
- Sticky translucent header, smooth scrolling, polished hero / features / pricing sections, and a working contact form with client-side validation
- Zero build step — open `index.html` directly or serve the folder

## Run locally

The site is fully static. Any of the following will work:

```bash
# Open the file directly
xdg-open index.html       # Linux
open index.html           # macOS

# Or serve with Python
python3 -m http.server 8000
# then visit http://localhost:8000

# Or any other static server
npx --yes serve .
```

## Project structure

```
.
├── index.html   # Markup and content
├── styles.css   # Design tokens, layout, components, themes
├── script.js    # Theme toggle, mobile menu, contact form
└── README.md
```

## Customizing

- Edit copy and sections directly in `index.html`.
- All colors, spacing, and radii are CSS custom properties at the top of `styles.css` — tweak `--primary`, `--accent`, `--bg`, etc. to rebrand.
- The dark theme is defined under `:root[data-theme="dark"]` in the same file.
