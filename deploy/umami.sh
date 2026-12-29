#!/bin/sh
# Runs at container start (nginx image: /docker-entrypoint.d). Turns
# UMAMI_SCRIPT_URL and UMAMI_WEBSITE_ID into nginx variables: the script tag
# nginx adds to each page, and the Umami origin the CSP must allow.
# Unset or invalid: no tag and nothing extra allowed, so no tracking.
set -eu

out=/etc/nginx/umami.conf
url="${UMAMI_SCRIPT_URL:-}"
id="${UMAMI_WEBSITE_ID:-}"
tag=""
origin=""

if [ -n "$url" ] || [ -n "$id" ]; then
  # Strict formats: both values end up in HTML and in the CSP header.
  if echo "$url" | grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._/-]*)?$' \
    && echo "$id" | grep -Eq '^[0-9a-fA-F-]{36}$'; then
    origin=$(echo "$url" | sed -E 's#^(https://[^/]+).*#\1#')
    tag="<script defer src=\"$url\" data-website-id=\"$id\"></script>"
    echo "umami: tracking via $origin"
  else
    echo "umami: UMAMI_SCRIPT_URL or UMAMI_WEBSITE_ID invalid, tracking off" >&2
  fi
fi

cat > "$out" <<EOF
map \$host \$umami_tag {
  default '$tag';
}
map \$host \$umami_origin {
  default '$origin';
}
EOF
