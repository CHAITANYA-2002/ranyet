"""Joins the frames from clip.ts into docs/media/ranyet.gif, .png and, where OpenCV exists, .mp4."""
import glob
import os
import sys

from PIL import Image

frames_dir, fps = sys.argv[1], 12
media = os.path.join("docs", "media")
os.makedirs(media, exist_ok=True)

pairs = zip(sorted(glob.glob(os.path.join(frames_dir, "a*.png"))), sorted(glob.glob(os.path.join(frames_dir, "v*.png"))))
frames = []
for left_file, right_file in pairs:
    left, right = Image.open(left_file).convert("RGB"), Image.open(right_file).convert("RGB")
    frame = Image.new("RGB", (left.width + right.width, left.height))
    frame.paste(left, (0, 0))
    frame.paste(right, (left.width, 0))
    frames.append(frame)

# One palette for the whole clip, taken from its start, middle and end, avoids flickering colours.
picks = [frames[0], frames[len(frames) // 2], frames[-1]]
sheet = Image.new("RGB", (frames[0].width, frames[0].height * len(picks)))
for i, pick in enumerate(picks):
    sheet.paste(pick, (0, i * pick.height))
palette = sheet.quantize(colors=128, method=Image.Quantize.MEDIANCUT)

# Identical neighbours become one longer frame.
kept, durations = [], []
for frame in frames:
    if kept and frame.tobytes() == kept[-1].tobytes():
        durations[-1] += 1000 // fps
    else:
        kept.append(frame)
        durations.append(1000 // fps)
durations[-1] += 2500
small = [f.quantize(palette=palette, dither=Image.Dither.NONE) for f in kept]
small[0].save(os.path.join(media, "ranyet.gif"), save_all=True, append_images=small[1:], duration=durations, loop=0, optimize=True)
frames[-1].save(os.path.join(media, "ranyet.png"), optimize=True)

try:
    import cv2
    import numpy
    video = cv2.VideoWriter(os.path.join(media, "ranyet.mp4"), cv2.VideoWriter_fourcc(*"mp4v"), fps, frames[0].size)
    for frame in frames + [frames[-1]] * fps * 2:
        video.write(cv2.cvtColor(numpy.array(frame), cv2.COLOR_RGB2BGR))
    video.release()
except ImportError:
    print("OpenCV is not installed, so no mp4 was written")
print(f"{len(frames)} frames, {len(kept)} different, {sum(durations) / 1000:.1f} seconds")
