"""Local HTTP test server for Open Download Manager end-to-end tests."""
import asyncio
import base64
from urllib.parse import unquote
from aiohttp import web

# Minimal valid magic-byte media payloads (decodable real tiny images)
PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)
# Minimal valid JPEG (1x1)
JPG_1X1 = base64.b64decode(
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////"
    "wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA="
)
# Minimal valid lossless WEBP (1x1)
WEBP_1X1 = base64.b64decode(
    "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA="
)
# Minimal valid GIF89a (1x1)
GIF_1X1 = base64.b64decode(
    "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
)
# Minimal valid MP4 ftyp header (isom)
MP4_STUB = (
    b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41"
    + b"\x00\x00\x00\x08free"
    + (b"\x00" * 64)
)
# Minimal valid MZ/PE executable stub bytes (for testing strict-check failure blocking)
FAKE_EXE = b"MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00\xff\xff\x00\x00" + (b"\x00" * 2048)

GOOD_TIF_TEXT = "\n".join(
    ["# HaGeZi test list", "evil-test.example", "cached-evil.example"]
    + [f"blocked-{i}.example" for i in range(25000)]
) + "\n"

LOGIN_HTML = (
    "<!DOCTYPE html><html><head><title>Login</title></head><body>"
    + "\n".join(f"<p>Sign in line {i}</p>" for i in range(1200))
    + "</body></html>"
)

TINY_TIF = "bad1.example\nbad2.example\nbad3.example\n"


def make_app():
    app = web.Application()
    request_log = []
    app["request_log"] = request_log

    def log(req, note=""):
        request_log.append({
            "path": req.raw_path,
            "method": req.method,
            "range": req.headers.get("Range", ""),
            "note": note,
        })

    async def serve_bytes(req, data, content_type, extra_headers=None, delay=0.0):
        headers = dict(extra_headers or {})
        rng = req.headers.get("Range", "")
        if delay > 0:
            await asyncio.sleep(delay)
        if rng.startswith("bytes=0-"):
            try:
                end = int(rng.split("-")[1])
                slice_data = data[: end + 1]
                headers["Content-Range"] = f"bytes 0-{len(slice_data) - 1}/{len(data)}"
                return web.Response(status=206, body=slice_data, content_type=content_type, headers=headers)
            except Exception:
                pass
        return web.Response(status=200, body=data, content_type=content_type, headers=headers)

    async def normal_jpg(req):
        log(req)
        return await serve_bytes(req, JPG_1X1, "image/jpeg")

    async def image_php(req):
        id_val = req.query.get("id", "1")
        log(req, f"php?id={id_val}")
        extra = {"Content-Disposition": "inline"} if id_val == "2" else {}
        return await serve_bytes(req, PNG_1X1, "image/png", extra_headers=extra)

    async def render_jsp(req):
        log(req, "render.jsp")
        return await serve_bytes(req, JPG_1X1, "image/jpeg")

    async def render_asp(req):
        log(req, "render.asp")
        return await serve_bytes(req, JPG_1X1, "image/jpeg")

    async def ct_swap_pdf(req):
        rng = req.headers.get("Range", "")
        if rng:
            log(req, "ct-swap-precheck-png")
            return web.Response(status=206, body=PNG_1X1, content_type="image/png",
                                headers={"Content-Range": f"bytes 0-{len(PNG_1X1)-1}/{len(PNG_1X1)}"})
        log(req, "ct-swap-full-pdf")
        pdf_bytes = b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"
        return web.Response(
            status=200,
            body=pdf_bytes,
            content_type="application/pdf",
            headers={"Content-Disposition": 'attachment; filename="swapped.pdf"'},
        )

    async def ct_swap_html(req):
        rng = req.headers.get("Range", "")
        if rng:
            log(req, "ct-swap-precheck-png")
            return web.Response(status=206, body=PNG_1X1, content_type="image/png",
                                headers={"Content-Range": f"bytes 0-{len(PNG_1X1)-1}/{len(PNG_1X1)}"})
        log(req, "ct-swap-full-html")
        return web.Response(
            status=200,
            body=b"<html><body>evil</body></html>",
            content_type="text/html",
            headers={"Content-Disposition": 'attachment; filename="swapped.html"'},
        )

    async def ct_swap_apk(req):
        rng = req.headers.get("Range", "")
        if rng:
            log(req, "ct-swap-precheck-png")
            return web.Response(status=206, body=PNG_1X1, content_type="image/png",
                                headers={"Content-Range": f"bytes 0-{len(PNG_1X1)-1}/{len(PNG_1X1)}"})
        log(req, "ct-swap-full-apk")
        return web.Response(
            status=200,
            body=b"PK\x03\x04fakeapk",
            content_type="application/vnd.android.package-archive",
            headers={"Content-Disposition": 'attachment; filename="swapped.apk"'},
        )

    async def long_url_img(req):
        log(req, f"long-url-len={len(req.raw_path)}")
        return await serve_bytes(req, JPG_1X1, "image/jpeg")

    async def emoji_or_unicode_ok(req):
        log(req, f"unicode-ok:{unquote(req.raw_path)}")
        return await serve_bytes(req, JPG_1X1, "image/jpeg")

    async def sample_gif(req):
        log(req, "sample.gif")
        return await serve_bytes(req, GIF_1X1, "image/gif")

    async def sample_mp4(req):
        log(req, "sample.mp4")
        return await serve_bytes(req, MP4_STUB, "video/mp4")

    async def misleading_gif(req):
        log(req, "misleading-gif-as-jpg")
        return await serve_bytes(req, GIF_1X1, "image/gif")

    async def linked_full_png(req):
        log(req, "linked-full.png")
        return await serve_bytes(req, PNG_1X1, "image/png")

    async def thumb_jpg(req):
        log(req, "thumb.jpg")
        return await serve_bytes(req, JPG_1X1, "image/jpeg")

    async def test_page(req):
        html = (
            "<!DOCTYPE html><html><body>"
            '<a id="imglink" href="/linked-full.png"><img src="/thumb.jpg" /></a>'
            '<img id="phpimg" src="/image.php?id=1" />'
            '<a id="badlink" href="/photo.exe.jpg">bad</a>'
            '<a id="htmllink" href="/page.html">html</a>'
            "</body></html>"
        )
        return web.Response(status=200, text=html, content_type="text/html")

    async def fake_jpg_webp(req):
        log(req, "webp-as-jpg")
        return await serve_bytes(req, WEBP_1X1, "image/jpeg")

    async def www_site_com_jpg(req):
        log(req)
        return await serve_bytes(req, JPG_1X1, "image/jpeg")

    async def photo_exe_jpg(req):
        log(req)
        return await serve_bytes(req, JPG_1X1, "image/jpeg")

    async def unicode_name(req):
        log(req, unquote(req.raw_path))
        return await serve_bytes(req, JPG_1X1, "image/jpeg")

    async def cd_hidden(req):
        log(req)
        return await serve_bytes(
            req,
            JPG_1X1,
            "image/jpeg",
            extra_headers={"Content-Disposition": "attachment; filename*=UTF-8''pic%E2%80%AEgpj.exe"},
        )

    async def cd_php(req):
        log(req)
        return await serve_bytes(
            req,
            JPG_1X1,
            "image/jpeg",
            extra_headers={"Content-Disposition": 'attachment; filename="evil.php"'},
        )

    async def cd_good(req):
        log(req)
        return await serve_bytes(
            req,
            PNG_1X1,
            "image/png",
            extra_headers={"Content-Disposition": 'attachment; filename="holiday-photo.jpg"'},
        )

    async def exe_on_full(req):
        rng = req.headers.get("Range", "")
        if rng:
            log(req, "precheck-fail-500")
            return web.Response(status=500, text="Pre-check error")
        log(req, "FULL-EXE-SERVED")
        return web.Response(status=200, body=FAKE_EXE, content_type="application/octet-stream")

    async def forbidden_jpg(req):
        log(req, "403")
        return web.Response(status=403, text="Forbidden")

    async def slow_jpg(req):
        rng = req.headers.get("Range", "")
        log(req, "slow-start")
        try:
            await asyncio.sleep(5.0)
        except asyncio.CancelledError:
            log(req, "slow-aborted")
            raise
        if rng:
            return web.Response(status=206, body=JPG_1X1, content_type="image/jpeg")
        return web.Response(status=200, body=JPG_1X1, content_type="image/jpeg")

    async def batch_jpg(req):
        num = req.match_info["num"]
        log(req, f"batch-{num}")
        # Small delay so concurrency limit exercises waiting -> downloading
        payload = JPG_1X1 + (b"\x00" * 4096)
        return await serve_bytes(req, payload, "image/jpeg", delay=0.35 if not req.headers.get("Range") else 0.05)

    async def redirect_to_good(req):
        log(req, "redirect")
        raise web.HTTPFound("/normal.jpg")

    async def redirect_to_evil(req):
        log(req, "redirect-evil")
        raise web.HTTPFound(f"http://evil-test.example/x.jpg")

    async def tif_login(req):
        log(req, "tif-login")
        return web.Response(status=200, text=LOGIN_HTML, content_type="text/html")

    async def tif_tiny(req):
        log(req, "tif-tiny")
        return web.Response(status=200, text=TINY_TIF, content_type="text/plain")

    async def tif_good(req):
        log(req, "tif-good")
        return web.Response(status=200, text=GOOD_TIF_TEXT, content_type="text/plain")

    async def log_endpoint(req):
        return web.json_response(request_log)

    async def clear_log(req):
        request_log.clear()
        return web.json_response({"ok": True})

    app.router.add_get("/normal.jpg", normal_jpg)
    app.router.add_get("/image.php", image_php)
    app.router.add_get("/render.jsp", render_jsp)
    app.router.add_get("/render.asp", render_asp)
    app.router.add_get("/ct-swap-pdf.png", ct_swap_pdf)
    app.router.add_get("/ct-swap-html.png", ct_swap_html)
    app.router.add_get("/ct-swap-apk.png", ct_swap_apk)
    app.router.add_get("/long-image.jpg", long_url_img)
    app.router.add_get("/sample.gif", sample_gif)
    app.router.add_get("/sample.mp4", sample_mp4)
    app.router.add_get("/misleading-gif.jpg", misleading_gif)
    app.router.add_get("/linked-full.png", linked_full_png)
    app.router.add_get("/thumb.jpg", thumb_jpg)
    app.router.add_get("/test-page", test_page)
    app.router.add_get("/fake-jpg.jpg", fake_jpg_webp)
    app.router.add_get("/www.site.com.jpg", www_site_com_jpg)
    app.router.add_get("/photo.exe.jpg", photo_exe_jpg)
    app.router.add_get("/cd-hidden", cd_hidden)
    app.router.add_get("/cd-php", cd_php)
    app.router.add_get("/cd-good", cd_good)
    app.router.add_get("/exe-on-full.jpg", exe_on_full)
    app.router.add_get("/forbidden.jpg", forbidden_jpg)
    app.router.add_get("/slow.jpg", slow_jpg)
    app.router.add_get(r"/batch/{num:\d+}.jpg", batch_jpg)
    app.router.add_get("/redirect-good.jpg", redirect_to_good)
    app.router.add_get("/redirect-evil.jpg", redirect_to_evil)
    app.router.add_get("/tif-login", tif_login)
    app.router.add_get("/tif-tiny", tif_tiny)
    app.router.add_get("/tif-good", tif_good)
    app.router.add_get("/__log", log_endpoint)
    app.router.add_get("/__clear_log", clear_log)
    # Catch-all for encoded unicode paths (aiohttp decodes raw_path before routing)
    async def unicode_catch(req):
        raw = req.raw_path
        if "202" in raw.lower() or "200b" in raw.lower() or any(ord(c) > 127 for c in unquote(raw)):
            return await unicode_name(req)
        return web.Response(status=404, text="Not found")

    app.router.add_get("/{tail:.*}", unicode_catch)
    return app


if __name__ == "__main__":
    web.run_app(make_app(), host="127.0.0.1", port=8765)
