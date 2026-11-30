#!/usr/bin/env bash
# TEMPORARY exploration for BT-5311.
set -x
ROOT=$PWD
OUT=$ROOT/explore-out; mkdir -p "$OUT"
P=$ROOT/.uat/install
B=$P/bin/beamtalk
export PATH=$P/bin:$PATH
W=$(mktemp -d); cd $W
$B new --app hello_release; cd hello_release
cat > src/counter.bt <<'BT'
// Copyright 2026 hello_release authors
// SPDX-License-Identifier: Apache-2.0

/// A counter actor whose state shape the upgrade preflight checks.
Actor subclass: Counter
  state: count = 0

  increment => count := count + 1
  count => count
BT
$B build; echo "build exit=$?"
$B release > $OUT/rel1.out 2>&1; echo "release exit=$?"; tail -5 $OUT/rel1.out
R=$PWD/_build/release/hello_release-0.1.0; L=$R/bin/hello_release
cat $R/releases/0.1.0/shapes.json; echo
$L version
$L eval "Beamtalk releaseInfo"; echo "eval exit=$?"
export RELEASE_COOKIE=PROBECOOKIE123 RELEASE_NODE=probe1
( $L foreground > $OUT/fg.out 2>&1 & echo $! > $OUT/fg.pid )
for i in $(seq 1 60); do $L ping && break; sleep 1; done
$L rpc "Beamtalk releaseInfo"; echo "rpc exit=$?"
$L rpc "Beamtalk version"; echo "rpc version exit=$?"
$L rpc "Counter spawn"; echo "rpc spawn exit=$?"
epmd -names
$L stop; echo "stop exit=$?"
for i in $(seq 1 30); do kill -0 $(cat $OUT/fg.pid) 2>/dev/null || break; sleep 1; done
kill -0 $(cat $OUT/fg.pid) 2>/dev/null && echo "FG STILL ALIVE"
cat $OUT/fg.out
epmd -names
$L ping; echo "ping-after-stop exit=$?"
# shape bump
cp -R $R $W/prev-0.1.0
sed -i.bak 's/  state: count = 0/  state: count = 0\n  state: total = 0/' src/counter.bt; rm -f src/counter.bt.bak
perl -0pi -e 's/  state: count = 0\n/  state: count = 0\n  state: total = 0\n/' src/counter.bt
sed -i.bak 's/^version = "0.1.0"/version = "0.2.0"/' beamtalk.toml; rm -f beamtalk.toml.bak
cat src/counter.bt beamtalk.toml
$B release --upgrade-from $W/prev-0.1.0; echo "upgrade-from bump exit=$?"
$B release --upgrade-from $R.tar.gz; echo "upgrade-from tgz exit=$?"
ls _build/release
cat _build/release/hello_release-0.2.0/releases/0.2.0/shapes.json; echo
# no shape change: compatible
git checkout -- . 2>/dev/null
perl -0pi -e 's/  state: total = 0\n//' src/counter.bt
$B release --upgrade-from $W/prev-0.1.0; echo "upgrade-from same exit=$?"
# TLS
T=$W/tls; mkdir -p $T; cd $T
cat > openssl.cnf <<'CNF'
[req]
distinguished_name = dn
prompt = no
[dn]
CN = beamtalk-uat
[v3_ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[v3_node]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth,clientAuth
subjectAltName = DNS:localhost,IP:127.0.0.1
CNF
openssl version
openssl req -x509 -new -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 2 -config openssl.cnf -extensions v3_ca -subj /CN=uat-ca; echo "ca=$?"
openssl req -new -newkey rsa:2048 -nodes -keyout node.key -out node.csr -config openssl.cnf -subj /CN=localhost; echo "csr=$?"
openssl x509 -req -in node.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out node.pem -days 2 -extfile openssl.cnf -extensions v3_node; echo "crt=$?"
openssl x509 -in node.pem -noout -text | grep -A1 -i 'alternative\|basic'
cat > ssl_dist.conf <<CONF
[{server, [{certfile, "$T/node.pem"}, {keyfile, "$T/node.key"}, {cacertfile, "$T/ca.pem"}, {verify, verify_peer}, {fail_if_no_peer_cert, true}, {secure_renegotiate, true}]},
 {client, [{certfile, "$T/node.pem"}, {keyfile, "$T/node.key"}, {cacertfile, "$T/ca.pem"}, {verify, verify_peer}, {secure_renegotiate, true}]}].
CONF
cd $W/hello_release
for IFACE in 0.0.0.0 127.0.0.1; do
  echo "######## TLS interface $IFACE"
  export RELEASE_DISTRIBUTION=tls RELEASE_HOST=127.0.0.1 RELEASE_DIST_INTERFACE=$IFACE RELEASE_SSL_DIST_OPTFILE=$T/ssl_dist.conf RELEASE_NODE=tls1
  ( $L foreground > $OUT/tls-$IFACE.out 2>&1 & echo $! > $OUT/tls.pid )
  for i in $(seq 1 60); do $L ping && break; sleep 1; done; echo "tls ping exit=$?"
  epmd -names
  # loopback client (no TLS env) on the same host: BT-5264
  ( unset RELEASE_DISTRIBUTION RELEASE_HOST RELEASE_DIST_INTERFACE RELEASE_SSL_DIST_OPTFILE; $L ping; echo "loopback-client ping exit=$?" )
  epmd -names
  ps -axo pid,args | grep epmd | grep -v grep
  $L ping; echo "tls ping after loopback client exit=$?"
  $L rpc "Beamtalk releaseInfo"; echo "tls rpc exit=$?"
  $L stop; echo "tls stop exit=$?"
  for i in $(seq 1 30); do kill -0 $(cat $OUT/tls.pid) 2>/dev/null || break; sleep 1; done
  cat $OUT/tls-$IFACE.out
  RELEASE_HOST=localhost $L ping; echo "host=localhost ping (expect down) exit=$?"
done
unset RELEASE_DISTRIBUTION RELEASE_HOST RELEASE_DIST_INTERFACE RELEASE_SSL_DIST_OPTFILE
RELEASE_DISTRIBUTION=tls $L ping; echo "tls missing vars exit=$?"
ps -axo pid,args | grep -E 'beam|epmd' | grep -v grep
