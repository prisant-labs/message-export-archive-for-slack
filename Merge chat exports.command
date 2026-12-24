#!/bin/bash
# Double-click to open the Message Archive merge page in your browser.
cd "$(dirname "$0")" && exec python3 merge_ui.py "$@"
