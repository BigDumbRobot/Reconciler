# App icon

Makes a macOS app icon (`.icns`): any SF Symbol in white on a rounded square with a top-to-bottom gradient.

```bash
./make-icon.sh briefcase.fill build/AppIcon.icns 3B82F6 1D4ED8
```

Arguments: SF Symbol name (browse them in Apple's free "SF Symbols" app), output file, top color, bottom color (hex).
Put the file in `Contents/Resources/` of an app and set `CFBundleIconFile` (the menu bar `build.sh` does this with
`ICNS=`). Needs Xcode command line tools (`swift`, `iconutil`).
