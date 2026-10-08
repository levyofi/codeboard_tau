#!/usr/bin/env python3
"""
Sample script to test the 'plotsforcodeboard' module.

This script tests:
1. Matplotlib line plot with plt.show(fig)  (TAU Codeboard style)
2. Matplotlib scatter plot with plt.show()
3. PIL Image generation and img.show()
4. Automated verification of Base64-encoded PNG output tags

Usage inside Docker:
    docker run --rm -v $(pwd):/workspace -w /workspace cobo/python python3 test_plotsforcodeboard.py
"""

import io
import sys
import base64
import re

# 1. Import plotsforcodeboard before or alongside matplotlib / PIL
import plotsforcodeboard
import matplotlib.pyplot as plt
import numpy as np
from PIL import Image


def test_matplotlib_with_fig():
    print("--- [Test 1] Matplotlib: plt.show(fig) ---")
    fig, ax = plt.subplots(figsize=(6, 4))
    x = np.linspace(0, 2 * np.pi, 100)
    y = np.sin(x)

    ax.plot(x, y, color="tab:blue", lw=2, label="sin(x)")
    ax.set_title("Sine Wave (plt.show(fig))")
    ax.set_xlabel("x")
    ax.set_ylabel("y")
    ax.legend()
    ax.grid(True)

    # Calling plt.show with fig argument (TAU recitation convention)
    plt.show(fig)


def test_matplotlib_without_fig():
    print("\n--- [Test 2] Matplotlib: plt.show() ---")
    np.random.seed(42)
    x = np.random.randn(50)
    y = 2 * x + np.random.randn(50)

    plt.scatter(x, y, color="tab:orange", alpha=0.7)
    plt.title("Scatter Plot (plt.show())")
    plt.xlabel("Variable X")
    plt.ylabel("Variable Y")

    # Calling standard plt.show() with no arguments
    plt.show()


def test_pil_image():
    print("\n--- [Test 3] PIL Image: img.show() ---")
    # Generate a simple 120x120 gradient image
    width, height = 120, 120
    gradient = Image.new("RGB", (width, height))
    pixels = gradient.load()

    for i in range(width):
        for j in range(height):
            pixels[i, j] = (int(i / width * 255), int(j / height * 255), 180)

    # Calling img.show()
    gradient.show()


def verify_output_validity():
    """
    Captures stdout while running tests and asserts valid PNG Base64 data.
    """
    print("\n--- [Self-Verification Check] Validating output format ---")
    old_stdout = sys.stdout
    captured = io.StringIO()
    try:
        sys.stdout = captured
        test_matplotlib_with_fig()
        test_matplotlib_without_fig()
        test_pil_image()
    finally:
        sys.stdout = old_stdout

    output = captured.getvalue()
    img_tags = re.findall(r'<img src="data:image/png;base64,([^"]+)"', output)

    print(f"Total <img ... /> tags detected: {len(img_tags)}")
    assert len(img_tags) == 3, f"Expected 3 image tags, got {len(img_tags)}"

    png_header = b"\x89PNG\r\n\x1a\n"
    for idx, b64_str in enumerate(img_tags, 1):
        raw_bytes = base64.b64decode(b64_str)
        assert raw_bytes.startswith(png_header), f"Image #{idx} is not a valid PNG!"
        print(f"  ✓ Image #{idx}: Valid PNG decoded successfully ({len(raw_bytes)} bytes)")

    print("\nAll tests passed successfully! Output is ready for Codeboard HTML console.")


if __name__ == "__main__":
    if "--verify" in sys.argv:
        verify_output_validity()
    else:
        # Run visual tests (prints HTML img tags)
        test_matplotlib_with_fig()
        test_matplotlib_without_fig()
        test_pil_image()
        # Also run automated verification
        verify_output_validity()
