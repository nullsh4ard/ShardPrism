# ShardPrism

**ShardPrism** je multiplatformová desktopová aplikácia postavená na dizajnovom jazyku **Apple Liquid Glass**, vytvorená pre ekosystém **NullShard**.

Umožňuje sťahovať YouTube videá a zvuk s presným výberom rozlíšenia, kontajnera, kodeku a kvality zvuku cez `yt-dlp` a `FFmpeg`. Aplikácia sa automaticky zostavuje pre všetky hlavné platformy cez **GitHub Actions** a kontroluje aktualizácie priamo z **GitHub Releases**.

---

## Podporované platformy

- **Windows** (`x64` — `.exe` inštalátor + portable)
- **macOS Apple Silicon** (`arm64` — `.dmg` + `.zip`)
- **macOS Intel** (`x64` — `.dmg` + `.zip`)
- **Linux** (`x64` — `.AppImage` + `.deb`)

---

## Funkcie

- **Apple Liquid Glass rozhranie**
  - Funkčná vrstva (bočný panel s *background extension*, horná lišta so *scroll-edge* efektom, priehľadné odznaky nad náhľadom videa) používa skutočný lom svetla (`refraction.js`).
  - Obsahová vrstva (karty, výber kvality, fronta, história, nastavenia) zostáva pevná a čitateľná.
  - Automatické prepínanie **Systém / Svetlý / Tmavý** režim.
- **Video + zvuk**
  - Skutočne dostupné rozlíšenia načítané zo streamov (až po `4K` / `8K`, `60 fps`, `HDR` a odhad veľkosti).
  - Kontajner: `MP4 (H.264 kompatibilný)`, `MP4 (najvyšší dátový tok)`, `MKV`, `WebM`.
  - Zvuková stopa: `Najlepšia pôvodná`, `AAC 256 kbps`, `Opus` alebo `Bez zvuku`.
- **Iba zvuk**
  - Formáty: `MP3`, `M4A`, bezstratový `FLAC`, `WAV`, `OPUS`.
  - Dátový tok (`Najlepšia VBR`, `320`, `256`, `192`, `128 kbps`) a vkladanie obalu + metadát.
- **Desktop ergonómia**
  - Presunutie (drag & drop) odkazu priamo do okna alebo rýchle vloženie cez `Ctrl+V` / `Cmd+V`.
  - Fronta s priebehom v reálnom čase (%, rýchlosť, ETA, fáza spracovania cez `FFmpeg`).
- **GitHub aktualizácie**
  - Automatická kontrola nových verzií z `nullsh4ard/ShardPrism`.
  - Aktualizácia jadra **`yt-dlp`** jedným kliknutím priamo z GitHubu.
- **Štúdio (pripravované)**
  - Pripravované moduly na **Upscaling videa** a **Zlepšenie kvality zvuku**.

---

## Lokálne spustenie

Vyžaduje **Node.js 20+**. Aplikácia si pri prvom spustení **automaticky stiahne a nainštaluje `yt-dlp` aj `FFmpeg`** z GitHubu (ak ich už nemáš v systéme) — nič netreba inštalovať ručne.

```bash
npm install
npm start
```

*(Na Windows v PowerShelli s obmedzeným `ExecutionPolicy` použi `npm.cmd start`.)*

Lokálny build pre aktuálny OS:

```bash
npm run build:win     # Windows x64
npm run build:mac     # macOS Intel (x64) + Apple Silicon (arm64)
npm run build:linux   # Linux x64
```

---

## Publikovanie na GitHub Releases (všetky 4 platformy)

Workflow `.github/workflows/release.yml` po vytvorení git tagu (`v*.*.*`) automaticky zostaví inštalátory pre Windows, Linux, macOS Intel aj macOS Apple Silicon a nahrá ich do **GitHub Releases**.

```bash
git init
git add .
git commit -m "ShardPrism v1.0.0"
git branch -M main
git remote add origin https://github.com/nullsh4ard/ShardPrism.git
git push -u origin main

git tag v1.0.0
git push origin v1.0.0
```
