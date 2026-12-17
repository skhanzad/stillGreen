#!/usr/bin/env bash
# Shallow clone (with blobs: pw-audit refuses lazy fetches) + sparse checkout of the Playwright project dir.
# repos.tsv columns: repo, Playwright project dir, test scope (relative to it), config file, clone depth (0 = full).
set -u
exp="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$exp/repos"
while IFS=$'\t' read -r repo project scope config depth; do
  name="${repo//\//__}"
  dir="$exp/repos/$name"
  if [[ -d "$dir/.git" ]]; then echo "$repo already cloned"; continue; fi
  start=$(date +%s)
  depth_args=(); [[ "$depth" -gt 0 ]] && depth_args=(--depth "$depth")
  if ! git clone -q "${depth_args[@]}" --single-branch --no-checkout "https://github.com/$repo.git" "$dir" 2>"$exp/repos/$name.clone.err"; then
    echo "$repo CLONE-FAILED: $(tail -1 "$exp/repos/$name.clone.err")"; continue
  fi
  git -C "$dir" sparse-checkout set "$project" >/dev/null 2>&1
  git -C "$dir" checkout -q 2>/dev/null
  echo "$repo cloned in $(( $(date +%s) - start ))s, $(du -sh "$dir/.git" | cut -f1), $(git -C "$dir" rev-list --count HEAD) commits"
done < "$exp/repos.tsv"
