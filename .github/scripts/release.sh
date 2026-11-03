#!/usr/bin/env bash
# For each commit on main where the version in manifest.json changed (oldest first), make release vX.Y.Z
# from that commit if it does not exist yet: zip of the faqaha-extension folder + notes from CHANGELOG.md.
set -euo pipefail
M=faqaha-extension/manifest.json
existing=$(gh release list --limit 1000 --json tagName --jq '.[].tagName')
prev=""
for c in $(git rev-list --reverse --first-parent HEAD -- "$M"); do
  v=$(git show "$c:$M" | jq -r .version)
  [ "$v" = "$prev" ] && continue
  prev=$v; t="v$v"
  if grep -qxF "$t" <<<"$existing"; then echo "$t: already released"; continue; fi

  rm -rf build && mkdir build
  git archive "$c" faqaha-extension | tar -x -C build
  (cd build && zip -qr -X "../faqaha-extension-$t.zip" faqaha-extension)

  git show "$c:CHANGELOG.md" 2>/dev/null \
    | awk -v t="$t" '$0 ~ "^## " t "( |$)" {f=1; next} f && /^## v/ {exit} f' > notes.md || true
  sed -i '/./,$!d' notes.md                       # no blank lines at the top
  if ! grep -q '[^[:space:]]' notes.md; then echo "لم تُكتب لهذا الإصدار ملاحظات منفصلة في سجل الإصدارات." > notes.md; fi
  cat >> notes.md <<'TXT'

---
**التثبيت:** نزّل ملف الـ zip أدناه وفكّ ضغطه في مجلد دائم، ثم افتح `chrome://extensions` وفعّل «وضع المطوّر»،
واضغط «تحميل إضافة غير مضغوطة» واختر المجلد `faqaha-extension`.
**التحديث:** استبدل محتويات المجلد بالنسخة الجديدة، ثم اضغط ↻ على بطاقة الإضافة وأعد تحميل صفحة المكتبة.
TXT

  if ! gh release create "$t" "faqaha-extension-$t.zip" --target "$c" --title "$t" --notes-file notes.md; then
    echo "::group::Why GitHub refused $t (response headers)"
    GH_DEBUG=api gh api -X POST "repos/$GITHUB_REPOSITORY/git/refs" -f ref="refs/tags/diag-$t" -f sha="$c" 2>&1 \
      | grep -iE '^< HTTP|x-accepted-github-permissions|x-oauth-scopes|"message"|documentation_url' || true
    gh api -X DELETE "repos/$GITHUB_REPOSITORY/git/refs/tags/diag-$t" >/dev/null 2>&1 || true
    echo "::endgroup::"
    exit 1
  fi
  echo "$t: released from $(git rev-parse --short "$c")"
  rm -f "faqaha-extension-$t.zip"
done
