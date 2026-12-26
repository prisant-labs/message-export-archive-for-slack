#!/bin/bash
# Double-click to turn automatic merging on (or off, if it is on). macOS only.
# When on, new captures in the save folder are merged into the archive by themselves.
cd "$(dirname "$0")" && python3 auto_merge.py --toggle
echo
python3 auto_merge.py --status
echo
read -n 1 -s -r -p "Press any key to close this window."
