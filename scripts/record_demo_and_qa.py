import asyncio
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "artifacts_qa"
OUT_DIR.mkdir(parents=True, exist_ok=True)
VIDEO_RAW_DIR = OUT_DIR / "raw_video"
VIDEO_RAW_DIR.mkdir(parents=True, exist_ok=True)
AUDIO_MP3 = OUT_DIR / "narration_en.mp3"
FINAL_MP4 = ROOT / "DeltaPulse_Solana_Hackathon_Demo.mp4"

TARGET_URL = os.environ.get("DELTAPULSE_URL", "http://127.0.0.1:4173/")

NARRATION = (
    "Meet DeltaPulse — a perp-hedged prediction market terminal built on Paradigm's dynamic pm-AMM on Solana. "
    "On load, DeltaPulse batches two Solana Devnet RPC calls to sync ten live crypto barrier pools from program G V 1 F, pairing real on-chain reserves with live perpetual mark prices and funding rates from Hyperliquid, OKX, and CoinGecko. "
    "Traders immediately spot the quant edge against Black-Scholes fair value, inspect Paradigm's time-decaying liquidity curve that bounds LP LVR, and trade in one tap with an auto-funded Devnet burner wallet. "
    "On the Perp Delta-Hedge Desk, DeltaPulse calculates analytical digital Greeks and outputs the exact Solana perpetual hedge ticket, flattening spot shock variance across twenty-percent market moves. "
    "Next, the Coherence Arb Scanner tracks live multi-outcome GroupMarkets on Devnet, flagging probability sums drifting past one hundred percent and routing one-tap rebalancing swaps. "
    "Finally, our open-source Oracle Resolver enforces a fifty-basis-point multi-venue quorum before deterministic on-chain settlement. "
    "DeltaPulse — live on Solana Devnet today."
)


async def generate_voiceover():
    import edge_tts

    proxies = urllib.request.getproxies()
    sys_proxy = proxies.get("https") or proxies.get("http")
    candidates = [None, sys_proxy] if sys_proxy else [None]
    last_err = None
    for attempt in range(3):
        for prx in candidates:
            try:
                print(f"[tts] Attempt {attempt + 1} proxy={prx}")
                comm = edge_tts.Communicate(NARRATION, voice="en-US-AndrewNeural", rate="+4%", proxy=prx)
                await comm.save(str(AUDIO_MP3))
                print(f"[tts] Saved {AUDIO_MP3} ({AUDIO_MP3.stat().st_size} bytes)")
                return
            except Exception as e:
                last_err = e
                print(f"[tts] Retryable error with proxy={prx}: {e}")
                await asyncio.sleep(1.5)
    raise RuntimeError(f"edge-tts failed after retries: {last_err}")


async def run_qa_and_record():
    js_errors = []
    console_errors = []

    async with async_playwright() as p:
        browser = await p.chromium.launch(channel="msedge", headless=True)

        # 1. Desktop 1280x720 HD video recording + E2E QA
        context = await browser.new_context(
            viewport={"width": 1280, "height": 720},
            record_video_dir=str(VIDEO_RAW_DIR),
            record_video_size={"width": 1280, "height": 720},
        )
        page = await context.new_page()
        page.on("pageerror", lambda err: js_errors.append(str(err)))
        page.on(
            "console",
            lambda msg: console_errors.append(msg.text)
            if msg.type == "error" and "429" not in msg.text
            else None,
        )

        print(f"[qa] Opening {TARGET_URL}")
        await page.goto(TARGET_URL, wait_until="networkidle", timeout=45000)
        await page.wait_for_timeout(4500)

        # Verify live Devnet pools rendered
        body_text = await page.inner_text("body")
        assert "DeltaPulse" in body_text, "Title missing"
        assert "SOL > $67" in body_text or "BTC > $50,500" in body_text, "Live Devnet markets did not render"

        await page.screenshot(path=str(OUT_DIR / "desktop_01_trade.png"), full_page=False)
        await page.wait_for_timeout(4500)

        # Click $25 quick button and execute 1-tap order
        btn25 = page.get_by_role("button", name="$25").first
        if await btn25.count():
            await btn25.click()
            await page.wait_for_timeout(1500)

        exec_btn = page.locator("button").filter(has_text="Buy YES").last
        if await exec_btn.count():
            await exec_btn.click()
            await page.wait_for_timeout(3000)

        # Smooth scroll slightly to show Paradigm decay curve + execution ledger
        await page.mouse.wheel(0, 340)
        await page.wait_for_timeout(4500)
        await page.mouse.wheel(0, -340)
        await page.wait_for_timeout(1200)

        # Scene 2: Perp Delta-Hedge Desk
        await page.get_by_role("button", name="Perp Delta-Hedge Desk").click()
        await page.wait_for_timeout(2500)
        hedge_text = await page.inner_text("body")
        assert "Exact Delta-Neutral Solana Perp Hedge Ticket" in hedge_text, "Hedge desk did not render"
        await page.screenshot(path=str(OUT_DIR / "desktop_02_hedge.png"), full_page=False)

        # Adjust exposure slider to 500
        slider = page.locator('input[type="range"]').first
        if await slider.count():
            await slider.fill("500")
            await slider.dispatch_event("change")
            await page.wait_for_timeout(4500)
        await page.wait_for_timeout(4500)

        # Scene 3: Coherence Arb Scanner
        await page.get_by_role("button", name="Coherence Arb Scanner").click()
        await page.wait_for_timeout(2500)
        arb_text = await page.inner_text("body")
        assert "SOL Price Band Dec 19" in arb_text or "Where will SOL close Friday" in arb_text, "Live GroupMarkets did not render"
        await page.screenshot(path=str(OUT_DIR / "desktop_03_coherence.png"), full_page=False)

        arb_btn = page.locator("button").filter(has_text="Buy NO").first
        if await arb_btn.count():
            await arb_btn.click()
            await page.wait_for_timeout(3500)

        await page.mouse.wheel(0, 300)
        await page.wait_for_timeout(4500)
        await page.mouse.wheel(0, -300)
        await page.wait_for_timeout(1200)

        # Scene 4: Oracle Resolver & Proofs
        await page.get_by_role("button", name="Oracle Resolver & Proofs").click()
        await page.wait_for_timeout(3000)
        await page.screenshot(path=str(OUT_DIR / "desktop_04_oracle.png"), full_page=False)
        await page.wait_for_timeout(7000)

        # Return to Trade Desk hero view for clean outro
        await page.get_by_role("button", name="Trade & Perp Edge").click()
        await page.wait_for_timeout(8500)

        video_path = await page.video.path()
        await context.close()

        # 2. Mobile 390x844 overflow QA
        m_ctx = await browser.new_context(viewport={"width": 390, "height": 844})
        m_page = await m_ctx.new_page()
        await m_page.goto(TARGET_URL, wait_until="networkidle", timeout=45000)
        await m_page.wait_for_timeout(4500)
        overflow = await m_page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
        await m_page.screenshot(path=str(OUT_DIR / "mobile_01_trade.png"), full_page=False)
        await m_ctx.close()
        await browser.close()

    print(f"[qa] JS_ERRORS={len(js_errors)} CONSOLE_ERRORS={len(console_errors)} MOBILE_OVERFLOW={overflow}px")
    if js_errors:
        print("JS_ERRORS:", js_errors)
    if console_errors:
        print("CONSOLE_ERRORS:", console_errors)
    assert len(js_errors) == 0, f"Page JS errors found: {js_errors}"
    assert len(console_errors) == 0, f"Console errors found: {console_errors}"
    assert overflow <= 0, f"Mobile horizontal overflow: {overflow}px"

    return Path(video_path)


def mux_video(webm_path: Path):
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        str(webm_path),
        "-i",
        str(AUDIO_MP3),
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "20",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
        "-movflags",
        "+faststart",
        str(FINAL_MP4),
    ]
    print("[mux]", " ".join(cmd))
    subprocess.run(cmd, check=True)
    print(f"[done] Built HD voiced demo: {FINAL_MP4} ({FINAL_MP4.stat().st_size / 1e6:.2f} MB)")


async def main():
    await generate_voiceover()
    webm = await run_qa_and_record()
    mux_video(webm)


if __name__ == "__main__":
    asyncio.run(main())
