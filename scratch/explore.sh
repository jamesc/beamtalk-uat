#!/usr/bin/env bash
# TEMPORARY exploration for BT-5311.
set -x
ROOT=$PWD
OUT=$ROOT/explore-out; mkdir -p "$OUT"
P=$ROOT/.uat/install
B=$(ls $P/bin/beamtalk $P/bin/beamtalk.exe 2>/dev/null | head -1)
export PATH=$P/bin:$PATH
find $P -maxdepth 3 | head -100
find $P -iname '*.md' | head -50
for f in $(grep -rIl 'RELEASE_DISTRIBUTION' $P 2>/dev/null | head -20); do echo "== $f"; done
for f in $(find $P -iname 'deploying*' ); do cp "$f" "$OUT/"; done
$B --version
$B --help
$B release --help
$B new --help
$B build --help
W=$(mktemp -d); cd $W
$B new hello_release
find hello_release -type f | head -50
for f in $(find hello_release -type f -not -path '*/.git/*' | head -20); do echo "===== $f"; head -80 "$f"; done
cd hello_release
timeout 300 $B release; echo "release exit=$?"
find . -maxdepth 4 -not -path './.git*' | grep -v '/lib/' | head -120
REL=$(find . -type d -path '*/rel/*' -maxdepth 4 | head -5); echo "REL=$REL"
for f in $(find . -path '*bin/hello_release*' -type f); do echo "===== $f"; cp "$f" "$OUT/$(basename $f).launcher"; done
L=$(find . -path '*bin/hello_release' -type f | head -1); echo "L=$L"
LC=$(find . -path '*bin/hello_release.cmd' -type f | head -1); echo "LC=$LC"
if [ -n "$L" ] && [ "$(uname -s | cut -c1-5)" != "MINGW" ]; then
  $L; echo "noargs exit=$?"
  $L help; echo "help exit=$?"
  $L version; echo "version exit=$?"
  $L ping; echo "ping-before exit=$?"
  ( $L start > $OUT/start.out 2>&1 & echo $! > $OUT/start.pid )
  sleep 15
  cat $OUT/start.out
  $L ping; echo "ping exit=$?"
  $L rpc 'Beamtalk releaseInfo'; echo "rpc exit=$?"
  $L rpc 'Beamtalk releaseInfo printString'; echo "rpc2 exit=$?"
  $L rpc '1 + 2'; echo "rpc3 exit=$?"
  epmd -names
  ps -axo pid,ppid,args | grep -i -E 'beam|epmd|erl' | grep -v grep
  $L stop; echo "stop exit=$?"
  sleep 5
  ps -axo pid,ppid,args | grep -i -E 'beam|epmd|erl' | grep -v grep
  epmd -names
  cat $OUT/start.out
  $L daemon; echo "daemon exit=$?"; sleep 10; $L ping; echo "ping-daemon exit=$?"; $L stop; echo "stop2 exit=$?"
fi
if [ -n "$LC" ]; then
  cmd //c "$(cygpath -w $LC)" help; echo "cmd help exit=$?"
  ( cmd //c "$(cygpath -w $LC)" start > $OUT/startw.out 2>&1 & )
  sleep 20; cat $OUT/startw.out
  cmd //c "$(cygpath -w $LC)" ping; echo "cmd ping exit=$?"
  cmd //c "$(cygpath -w $LC)" rpc "Beamtalk releaseInfo"; echo "cmd rpc exit=$?"
  cmd //c "$(cygpath -w $LC)" stop; echo "cmd stop exit=$?"
fi
grep -a -o -E '(RELEASE_[A-Z_]+|--upgrade-from[^"]{0,200}|shape[^"]{0,120})' $B | sort | uniq -c | sort -rn | head -80
find . -name '*.app' -o -name 'sys.config*' -o -name 'vm.args*' -o -name '*.rel' | head -20
for f in $(find . \( -name 'sys.config*' -o -name 'vm.args*' -o -name '*.rel' \) | head -8); do echo "===== $f"; cat "$f"; done
