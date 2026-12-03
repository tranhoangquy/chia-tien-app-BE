#!/usr/bin/env bash
set -euo pipefail

ip="${1:?Usage: setup_local_device_tls.sh PRIVATE_LAN_IP}"
if [[ ! "$ip" =~ ^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.) ]]; then
  echo 'Expected a private LAN IPv4 address' >&2
  exit 2
fi

tls_dir="$(cd "$(dirname "$0")/.." && pwd)/.local-tls"
mkdir -p "$tls_dir"
chmod 700 "$tls_dir"
ca_key="$tls_dir/local-test-ca.key"
ca_cert="$tls_dir/local-test-ca.crt"
server_key="$tls_dir/server-$ip.key"
server_csr="$tls_dir/server-$ip.csr"
server_cert="$tls_dir/server-$ip.crt"

if [[ ! -f "$ca_key" || ! -f "$ca_cert" ]]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
    -noenc -days 365 -sha256 -subj '/CN=Tripi Local Test CA' \
    -addext 'basicConstraints=critical,CA:TRUE' \
    -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout "$ca_key" -out "$ca_cert" >/dev/null 2>&1
fi
if [[ ! -f "$server_key" || ! -f "$server_cert" ]]; then
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
    -noenc -sha256 -subj '/CN=Tripi Local Test API' \
    -addext "subjectAltName=IP:$ip" \
    -addext 'extendedKeyUsage=serverAuth' \
    -addext 'basicConstraints=critical,CA:FALSE' \
    -keyout "$server_key" -out "$server_csr" >/dev/null 2>&1
  openssl x509 -req -in "$server_csr" -CA "$ca_cert" -CAkey "$ca_key" \
    -CAcreateserial -days 30 -sha256 -copy_extensions copy \
    -out "$server_cert" >/dev/null 2>&1
fi
chmod 600 "$ca_key" "$server_key"
openssl verify -CAfile "$ca_cert" "$server_cert"
openssl x509 -in "$server_cert" -noout -checkip "$ip"
printf 'CA to trust on iPhone: %s\nServer cert: %s\nServer key: %s\n' \
  "$ca_cert" "$server_cert" "$server_key"
