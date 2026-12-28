# Sharpivo Vault

Public dual-channel resource hub for **Sharpivo AI** (`@sharpivoai`) and **Sharpivo Dev** (`@sharpivodev`).

- **Live Site:** https://sharpivohq.github.io/sharpivo-vault/
- **AI Bio Link:** https://sharpivohq.github.io/sharpivo-vault/#ai
- **Dev Bio Link:** https://sharpivohq.github.io/sharpivo-vault/#dev
- **Direct Drop Links:** `.../#<slug>` auto-detects the matching channel (`ai` or `dev`), applies that channel's palette, and scrolls straight to the card.
- **Custom Domain:** Ready for `sharpivo.com` (add a `CNAME` file when DNS is configured)

## Data Files

- `data/ai_drops.json` — **Sharpivo AI** workflows, open-source tools, setup guides, and prompts
- `data/dev_drops.json` — **Sharpivo Dev** code diffs, architecture blueprints, and internals cheat sheets
- `code/` — Downloadable standalone source files referenced by Vault drops (e.g. `code/physics.ts`)

## Local Preview

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080` (or `/#ai` and `/#dev`).
