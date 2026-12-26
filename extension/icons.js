(function (root) {
  "use strict";

  function createCanvas(size) {
    if (typeof OffscreenCanvas !== "undefined") {
      return new OffscreenCanvas(size, size);
    }
    if (typeof document !== "undefined") {
      const c = document.createElement("canvas");
      c.width = size;
      c.height = size;
      return c;
    }
    return null;
  }

  function drawIconCanvas(size = 64, bg = "#2563eb", mode = "download") {
    const canvas = createCanvas(size);
    if (!canvas) return null;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    const s = size / 64;
    ctx.scale(s, s);

    const r = 14;
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.moveTo(r, 0);
    ctx.arcTo(64, 0, 64, 64, r);
    ctx.arcTo(64, 64, 0, 64, r);
    ctx.arcTo(0, 64, 0, 0, r);
    ctx.arcTo(0, 0, 64, 0, r);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 6;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (mode === "blocked") {
      ctx.beginPath();
      ctx.moveTo(20, 20);
      ctx.lineTo(44, 44);
      ctx.moveTo(44, 20);
      ctx.lineTo(20, 44);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.moveTo(32, 14);
      ctx.lineTo(32, 39);
      ctx.moveTo(21, 29);
      ctx.lineTo(32, 40);
      ctx.lineTo(43, 29);
      ctx.moveTo(16, 48);
      ctx.lineTo(48, 48);
      ctx.stroke();
    }

    return { canvas, ctx, size };
  }

  async function createIconDataUrl(bg = "#2563eb", mode = "download") {
    const drawn = drawIconCanvas(64, bg, mode);
    if (!drawn || typeof drawn.canvas.convertToBlob !== "function") return "";
    const blob = await drawn.canvas.convertToBlob({ type: "image/png" });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return `data:image/png;base64,${btoa(binary)}`;
  }

  async function setToolbarIcon(api, bg = "#2563eb", mode = "download") {
    try {
      const drawn = drawIconCanvas(64, bg, mode);
      if (!drawn) return;
      const imageData = drawn.ctx.getImageData(0, 0, drawn.size, drawn.size);
      await api.action.setIcon({ imageData });
    } catch {
      // Ignore if browser rejects dynamic canvas icons
    }
  }

  root.ODMIcons = { drawIconCanvas, createIconDataUrl, setToolbarIcon };
})(globalThis);
