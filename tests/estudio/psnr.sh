#!/bin/sh
# Estudio AVI vs BoxPro: ¿salen iguales dos exportaciones? PSNR por fotograma entre A y B.
#   sh tests/estudio/psnr.sh A.mp4 B.mp4
# Imprime cuántos fotogramas son idénticos, el PSNR mínimo de los distintos y si el vídeo decodificado es
# idéntico bit a bit.
a=$1; b=$2; t=$(mktemp)
ffmpeg -v error -i "$a" -i "$b" -lavfi "[0:v][1:v]psnr=stats_file=$t" -f null - 2>/dev/null
n=$(wc -l < "$t" | tr -d ' ')
same=$(grep -c "psnr_avg:inf" "$t")
min=$(grep -v "psnr_avg:inf" "$t" | sed -E 's/.*psnr_avg:([0-9.]+).*/\1/' | sort -g | head -1)
ma=$(ffmpeg -v error -i "$a" -map 0:v -f md5 - 2>/dev/null); mb=$(ffmpeg -v error -i "$b" -map 0:v -f md5 - 2>/dev/null)
echo "$(basename "$a") vs $(basename "$b"): $same/$n fotogramas idénticos · PSNR mín de los distintos: ${min:-—} dB · bit a bit: $([ "$ma" = "$mb" ] && echo sí || echo no)"
rm -f "$t"
