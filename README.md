# scene-render

Turns an HTML page into a video, one exact frame at a time.

![Example scene](media/example.gif)

Screen recording an animation drops frames, and the heavier the scene, the worse it gets. Here the clock is not involved. The page exposes a `seek(t)` function that draws the scene at a given second, and scene-render asks for frame 0, frame 1, frame 2 and so on, taking as long as each one needs. The same page always gives the same video.

One file, no npm dependencies. It drives the Chrome you already have and pipes the frames to ffmpeg.

## Use

You need Node 22 or later, Chrome or Chromium, and ffmpeg.

```sh
git clone https://github.com/ddatakrash/scene-render
cd scene-render
node scene-render.mjs example/scene.html -o example.mp4
```

```
  -o, --out <file>      .mp4, .webm or .gif (default: out.mp4)
  -d, --duration <s>    length in seconds (default: window.duration of the page)
  -r, --fps <n>         frames per second (default: 30)
  -s, --size <WxH>      frame size (default: 1920x1080)
      --stills <list>   save PNG stills at these times, such as 0,1.5,3, instead of a video
      --chrome <path>   Chrome or Chromium (default: $CHROME_PATH or the usual places)
      --ffmpeg <path>   ffmpeg (default: ffmpeg)
```

`--stills` is the one to use while designing: check three moments in a second instead of rendering the whole thing.

## Writing a scene

Any page works, with SVG, canvas, WebGL or plain CSS, as long as it defines `seek`:

```html
<h1 id="title">Hello</h1>
<script>
  window.duration = 2;
  window.seek = (t) => {
    title.style.opacity = Math.min(1, t / 0.5);
  };
</script>
```

- Work out everything from `t`. If a value depends on the previous frame, stills and videos will not match.
- `seek` can be async. The frame is taken when it resolves, so it can wait for an image or a video to reach the right time.
- To bring an existing CSS animation along, pause it and set its time: `document.getAnimations().forEach((a) => { a.pause(); a.currentTime = t * 1000; })`.
- For a live preview, call `seek` from `requestAnimationFrame` when the page is opened by hand.

## Tests

`npm test`. One of them renders a scene whose gray level is the frame number, decodes the video and checks every frame. Tests that need Chrome and ffmpeg are skipped where those are missing.

## License

[MIT](LICENSE)
