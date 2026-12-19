# Clone the factory through the app credentials without logging in on a personal git account
# Create a private key in the app installation settings in the organization in Github and set the KEY variable below

APP_ID=6239900                # App settings → "App ID"
KEY=./keys/factory-key.pem    # the downloaded private key
REPO=myrstack-ab/anthill-factory      # owner/name of the repo to clone

b64() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
now=$(date +%s)
h=$(printf '{"alg":"RS256","typ":"JWT"}' | b64)
p=$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' $((now-60)) $((now+540)) "$APP_ID" | b64)
s=$(printf '%s.%s' "$h" "$p" | openssl dgst -sha256 -sign "$KEY" | b64)
JWT="$h.$p.$s"

api() { curl -s -H "Authorization: Bearer $JWT" -H "Accept: application/vnd.github+json" "$@"; }
INST=$(api "https://api.github.com/repos/$REPO/installation" | sed -n 's/^  "id": \([0-9]*\),*$/\1/p')
export GH_APP_TOKEN=$(api -X POST "https://api.github.com/app/installations/$INST/access_tokens" \
  | sed -n 's/.*"token": *"\([^"]*\)".*/\1/p')

fgit() {
  git -c credential.helper= \
    -c credential.helper='!f() { echo username=x-access-token; echo "password=$GH_APP_TOKEN"; }; f' \
    $@
}

bootstrap() {
  git -c credential.helper= \
      -c credential.helper='!f() { echo username=x-access-token; echo "password=$GH_APP_TOKEN"; }; f' \
      clone "https://github.com/$REPO.git"
}
