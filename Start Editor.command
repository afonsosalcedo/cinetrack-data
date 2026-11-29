#!/bin/zsh -l
# Double-click to start the CineTrack editor and open it in the browser.
# Close this Terminal window, or press Control-C in it, to stop the editor.

cd "${0:A:h}/editor" || exit 1
URL="http://localhost:3000"

if ! command -v node >/dev/null; then
  echo "Node.js is not installed. Get it from https://nodejs.org and try again."
  read -k 1 "?Press any key to close."
  exit 1
fi

# Already running, from an earlier double-click: just show it.
if curl -s -o /dev/null "$URL/api/manifest"; then
  open "$URL"
  exit 0
fi

[ -d node_modules ] || npm install || exit 1

# Open the browser once the editor answers.
(
  for attempt in {1..40}; do
    curl -s -o /dev/null "$URL/api/manifest" && break
    sleep 0.25
  done
  open "$URL"
) &

exec node server.js
