# Bundled typefaces

Self-hosted, not loaded from a CDN. The relay serves `default-src 'self'; font-src 'self'`
and nothing third-party may touch the receiver page — anything loaded there can read
scanned values. See [security.md](../../../../docs/security.md) and non-negotiable 7 in
`CLAUDE.md`.

| File | Family | Source |
| --- | --- | --- |
| `space-grotesk-latin.woff2` | Space Grotesk, variable 300–700 | [floriankarsten/space-grotesk](https://github.com/floriankarsten/space-grotesk) |
| `jetbrains-mono-latin.woff2` | JetBrains Mono, variable 100–800 | [JetBrains/JetBrainsMono](https://github.com/JetBrains/JetBrainsMono) |

Both are Latin-only subsets (the `latin` `unicode-range` slice Google Fonts ships), which
is why the pair costs 53 KB rather than several hundred. Both are variable fonts, so every
weight the UI uses comes out of one file per family.

Both are licensed under the SIL Open Font License 1.1; the full texts are alongside the
fonts as `OFL-SpaceGrotesk.txt` and `OFL-JetBrainsMono.txt`.

## Replacing them

Refetch the Latin subset for a variable range and overwrite in place:

```
curl -A "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36" \
  "https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400..700&family=JetBrains+Mono:wght@400..700&display=swap"
```

The `/* latin */` block in the response names the `.woff2` to download. The `User-Agent`
matters: without a modern one the API answers with `.ttf`.
