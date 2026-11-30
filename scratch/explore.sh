#!/usr/bin/env bash
# TEMPORARY exploration for BT-5311.
set -x
ROOT=$PWD
OUT=$ROOT/explore-out; mkdir -p "$OUT"
P=$ROOT/.uat/install
B=$P/bin/beamtalk
export PATH=$P/bin:$PATH
grep -rIl -i 'shape' $P/share/beamtalk | head -20
grep -rIn -i -E 'shape[_ ]?version|shapeVersion|migrat' $P/share/beamtalk 2>/dev/null | grep -v corpus.json | head -40
grep -a -o -E '[^"]{0,160}(Shape changed|unmigrated|without a migration|migration)[^"]{0,200}' $B | sort -u | head -60
grep -a -o -E '[^"]{0,100}(shape:|version:|migrate:|migrateFrom)[^"]{0,100}' $B | grep -i -E 'shape|migrat' | sort -u | head -40
python3 - "$P/share/beamtalk/corpus.json" <<'PY'
import json,sys,re
s=open(sys.argv[1]).read()
for m in re.finditer(r'.{0,300}(shape[ -]?version|migrat).{0,300}', s, re.I):
    print('---', m.group(0)[:600])
PY
W=$(mktemp -d); cd $W
$B new --app hello_release; cd hello_release
cat > src/counter.bt <<'BT'
// Copyright 2026 hello_release authors
// SPDX-License-Identifier: Apache-2.0

/// A counter actor.
Actor subclass: Counter
  state: count = 0

  increment => count := count + 1
  count => count
BT
$B release > /dev/null 2>&1; echo "rel1=$?"
cp -R _build/release/hello_release-0.1.0 $W/prev
sed -i 's/^version = "0.1.0"/version = "0.2.0"/' beamtalk.toml
try() {
  printf '%s\n' "$1" > src/counter.bt
  echo "######## candidate:"; cat src/counter.bt
  $B build; echo "build=$?"
  $B release --upgrade-from $W/prev 2>&1 | sed -n '/Upgrade check/,/errors/p'; echo "upgrade=${PIPESTATUS[0]}"
}
try 'Actor subclass: Counter
  shapeVersion: 2
  state: count = 0
  state: total = 0

  count => count'
try 'Actor subclass: Counter
  shape: 2
  state: count = 0
  state: total = 0

  count => count'
try 'Actor subclass: Counter
  version: 2
  state: count = 0
  state: total = 0

  count => count'
try 'Actor subclass: Counter
  state: count = 0
  state: total = 0

  class shapeVersion => 2
  count => count'
try 'Actor subclass: Counter shapeVersion: 2
  state: count = 0
  state: total = 0

  count => count'
# in-place deploy dir
D=$W/deploy
printf '%s\n' 'Actor subclass: Counter
  state: count = 0

  count => count' > src/counter.bt
sed -i 's/^version = "0.2.0"/version = "1.0.0"/' beamtalk.toml
$B release --output $D 2>&1 | tail -3; echo "out1=$?"; ls -a $D; cat $D/.beamtalk-release
sed -i 's/^version = "1.0.0"/version = "1.1.0"/' beamtalk.toml
$B release --output $D 2>&1 | tail -3; echo "out2=${PIPESTATUS[0]}"; ls -a $D $D/releases
$D/bin/hello_release version
