#!/usr/bin/env bash
# Generates demo catalog artwork for Nebula (original AI art, poster + backdrop per film).
set -u
cd /home/z/my-project/nebula/public/demo

POSTER="864x1152"
BACK="1344x768"

gen() { # name size prompt
  if [ -s "$1" ]; then echo "skip $1"; return; fi
  z-ai image -p "$3" -o "$1" -s "$2" >/dev/null 2>&1 && echo "ok $1" || echo "FAIL $1"
}

gen poster-bbb.png $POSTER "Whimsical 3D animated movie poster art: a huge fluffy grey rabbit standing in a sunny green forest meadow with butterflies, chubby rodent bullies hiding in grass, warm sunlight, Pixar-style high quality render, cinematic composition, no text, no typography, no letters"
gen backdrop-bbb.png $BACK "3D animation film still: giant fluffy grey rabbit in a sunlit lush green forest meadow, butterflies, flowers, wide cinematic shot, warm golden light, high quality render, no text"

gen poster-sintel.png $POSTER "Epic fantasy movie poster art: a lone warrior woman in ragged green cloak and leather armor holding a staff, facing a majestic dragon silhouette against stormy mountain peaks, dramatic teal and orange color palette, cinematic, high quality digital painting, no text, no typography, no letters"
gen backdrop-sintel.png $BACK "Fantasy film still: snowy mountain pass at dusk, a small cloaked figure with a staff walking toward distant dragon silhouette, moody blue-teal palette, cinematic wide shot, high quality, no text"

gen poster-tos.png $POSTER "Sci-fi movie poster art: futuristic city of Amsterdam with canals, towering menacing robots in the sky, a group of resistance soldiers and scientists on a bridge, steel blue and grey palette, gritty cinematic atmosphere, high quality, no text, no typography, no letters"
gen backdrop-tos.png $BACK "Sci-fi film still: dystopian futuristic Amsterdam, dark canals, giant robots walking in the mist between buildings, soldiers in foreground, steel blue color grading, cinematic wide shot, high quality, no text"

gen poster-ed.png $POSTER "Surreal animated movie poster art: two men standing inside an infinite mechanical world of cables, pistons and impossible machinery corridors, one elderly guide with top hat and one curious youth, dark industrial fantasy, moody lighting, high quality, no text, no typography, no letters"
gen backdrop-ed.png $BACK "Surreal film still: endless dark machine corridor with cables and giant pistons, two small figures walking through, green-amber industrial lighting, cinematic wide shot, high quality, no text"

gen poster-jellyfish.png $POSTER "Deep sea documentary movie poster art: a translucent glowing jellyfish drifting in dark blue ocean water, bioluminescent tentacles, tiny light particles, dramatic dark blue palette, photorealistic, high quality, no text, no typography, no letters"
gen backdrop-jellyfish.png $BACK "Underwater film still: translucent jellyfish glowing against deep dark blue ocean, beams of faint light from above, photorealistic, cinematic wide shot, high quality, no text"

cd /home/z/my-project/nebula/public
gen icon-512.png 1024x1024 "Minimalist app icon: bold letter N monogram in white on deep crimson red gradient background, subtle nebula star field in background, flat modern design, centered, rounded square feel, no extra text"
echo "done"
