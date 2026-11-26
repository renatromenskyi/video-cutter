#!/bin/bash
# ============================================================
#  Video Cutter — загрузка файлов ffmpeg (нужно один раз)
#  Дважды кликни по этому файлу, подожди завершения.
# ============================================================

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

echo "================================================="
echo "  Video Cutter — загрузка файлов ffmpeg"
echo "================================================="
echo ""
echo "Файлы скачиваются один раз и сохраняются локально."
echo "После этого приложение работает без интернета."
echo ""

if ! command -v curl &>/dev/null; then
    echo "ОШИБКА: команда curl не найдена."
    read -p "Нажмите Enter..."
    exit 1
fi

mkdir -p "$DIR/vendor"
mkdir -p "$DIR/ffmpeg-core"

echo "Скачиваю пакеты из npm-реестра..."
echo ""

TMP_FFMPEG=$(mktemp /tmp/ffmpeg_pkg_XXXXX.tgz)
TMP_CORE=$(mktemp /tmp/ffmpeg_core_XXXXX.tgz)
ERRORS=0

# Совместимая пара: @ffmpeg/ffmpeg@0.11.6 + @ffmpeg/core@0.11.0
printf "  %-45s " "@ffmpeg/ffmpeg@0.11.6"
curl -sL --max-time 60 -o "$TMP_FFMPEG" \
    "https://registry.npmjs.org/@ffmpeg/ffmpeg/-/ffmpeg-0.11.6.tgz"
if [ $? -ne 0 ] || [ "$(wc -c < "$TMP_FFMPEG" | tr -d ' ')" -lt 10000 ]; then
    echo "ОШИБКА"; ERRORS=$((ERRORS+1))
else
    echo "OK"
fi

printf "  %-45s " "@ffmpeg/core@0.11.0 (~23 МБ, подождите)"
curl -sL --max-time 180 -o "$TMP_CORE" \
    "https://registry.npmjs.org/@ffmpeg/core/-/core-0.11.0.tgz"
if [ $? -ne 0 ] || [ "$(wc -c < "$TMP_CORE" | tr -d ' ')" -lt 1000 ]; then
    echo "ОШИБКА"; ERRORS=$((ERRORS+1))
else
    echo "OK"
fi

if [ $ERRORS -eq 0 ]; then
    echo ""
    echo "Извлекаю файлы..."

    tar -xzf "$TMP_FFMPEG" --strip-components=2 -C "$DIR/vendor/" \
        package/dist/ffmpeg.min.js \
        package/dist/046d0074eee1d99a674a.js \
        package/dist/ffmpeg.min.js.map 2>/dev/null \
        && echo "  vendor/ffmpeg.min.js + .map          OK" \
        || { echo "  ОШИБКА: vendor/ffmpeg.min.js"; ERRORS=$((ERRORS+1)); }

    tar -xzf "$TMP_CORE" --strip-components=2 -C "$DIR/ffmpeg-core/" \
        package/dist/ffmpeg-core.js \
        package/dist/ffmpeg-core.wasm \
        package/dist/ffmpeg-core.worker.js 2>/dev/null \
        && echo "  ffmpeg-core/ (3 файла)               OK" \
        || { echo "  ОШИБКА: ffmpeg-core"; ERRORS=$((ERRORS+1)); }
fi

rm -f "$TMP_FFMPEG" "$TMP_CORE"

# Шрифты для субтитров (из Google Fonts GitHub)
echo ""
echo "Скачиваю шрифты для субтитров..."
mkdir -p "$DIR/fonts"

FONTS_OK=1
for FONT_URL in \
    "https://github.com/google/fonts/raw/main/apache/roboto/static/Roboto-Regular.ttf" \
    "https://github.com/google/fonts/raw/main/apache/roboto/static/Roboto-Bold.ttf" \
    "https://github.com/google/fonts/raw/main/ofl/bebasneue/BebasNeue-Regular.ttf"; do
    FONT_FILE=$(basename "$FONT_URL")
    printf "  %-35s " "$FONT_FILE"
    if [ -f "$DIR/fonts/$FONT_FILE" ] && [ "$(wc -c < "$DIR/fonts/$FONT_FILE")" -gt 10000 ]; then
        echo "уже есть"
    else
        curl -sL --max-time 30 -o "$DIR/fonts/$FONT_FILE" "$FONT_URL"
        SZ=$(wc -c < "$DIR/fonts/$FONT_FILE" | tr -d ' ')
        if [ "$SZ" -gt 10000 ]; then echo "OK ($((SZ/1024)) КБ)"
        else echo "ОШИБКА"; FONTS_OK=0; fi
    fi
done

[ "$FONTS_OK" -eq 0 ] && echo "  Предупреждение: некоторые шрифты не загружены (субтитры без шрифта не работают)"
echo ""

if [ $ERRORS -gt 0 ]; then
    echo "ОШИБКА: загрузка не завершена. Проверьте интернет и попробуйте снова."
    read -p "Нажмите Enter..."
    exit 1
fi

wasm_size=$(wc -c < "$DIR/ffmpeg-core/ffmpeg-core.wasm" | tr -d ' ')
if [ "$wasm_size" -lt 10000000 ]; then
    echo "ОШИБКА: ffmpeg-core.wasm слишком мал. Попробуйте снова."
    read -p "Нажмите Enter..."
    exit 1
fi

echo "================================================="
echo "  Успешно! Все файлы загружены."
echo "================================================="
echo ""
echo "Теперь запустите start.command чтобы открыть приложение."
echo ""
read -p "Нажмите Enter для закрытия..."
