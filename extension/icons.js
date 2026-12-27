(function (root) {
  "use strict";

  function createCanvas(size) {
    if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(size, size);
    if (typeof document !== "undefined") {
      const c = document.createElement("canvas");
      c.width = size;
      c.height = size;
      return c;
    }
    return null;
  }

  // Draws the Open Download Manager mark (open ring + downward arrow) in code.
  function drawIconCanvas(size = 64, color = "#0052ff", mode = "download") {
    const canvas = createCanvas(size);
    if (!canvas) return null;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    const s = size / 64;
    ctx.scale(s, s);
    ctx.strokeStyle = color;
    ctx.lineCap = "butt";
    ctx.lineJoin = "miter";

    // Open circular ring with a clean gap at the top for the arrow stem
    ctx.lineWidth = 6.2;
    ctx.beginPath();
    ctx.arc(32, 34, 21.5, -Math.PI / 2 + 0.44, Math.PI * 1.5 - 0.44);
    ctx.stroke();

    if (mode === "blocked") {
      ctx.strokeStyle = "#ef4444";
      ctx.lineWidth = 5.5;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(23, 25);
      ctx.lineTo(41, 43);
      ctx.moveTo(41, 25);
      ctx.lineTo(23, 43);
      ctx.stroke();
      return { canvas, ctx, size };
    }

    // Center arrow stem + sharp chevron head matching the logo image
    ctx.fillStyle = color;
    ctx.fillRect(28.9, 10, 6.2, 23);
    ctx.beginPath();
    ctx.moveTo(19, 30.5);
    ctx.lineTo(23.5, 26.2);
    ctx.lineTo(32, 34.7);
    ctx.lineTo(40.5, 26.2);
    ctx.lineTo(45, 30.5);
    ctx.lineTo(32, 43.5);
    ctx.closePath();
    ctx.fill();

    return { canvas, ctx, size };
  }

  async function createIconDataUrl(color = "#0052ff", mode = "download") {
    const drawn = drawIconCanvas(64, color, mode);
    if (!drawn || typeof drawn.canvas.convertToBlob !== "function") return "";
    const blob = await drawn.canvas.convertToBlob({ type: "image/png" });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return `data:image/png;base64,${btoa(binary)}`;
  }

  root.ODMIcons = { drawIconCanvas, createIconDataUrl };
})(globalThis);
