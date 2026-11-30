#!/usr/bin/env bash
# TEMPORARY exploration for BT-5311.
set -x
ROOT=$PWD
OUT=$ROOT/explore-out; mkdir -p "$OUT"
P=$ROOT/.uat/install
B=$(ls $P/bin/beamtalk $P/bin/beamtalk.exe 2>/dev/null | head -1)
export PATH=$P/bin:$PATH
$B --version
W=$(mktemp -d); cd $W
$B new --app hello_release
for f in $(find hello_release -type f -not -path '*/.git*' -not -name '*.md' -not -name Justfile | head -20); do echo "===== $f"; cat "$f"; done
cd hello_release
$B release; echo "release exit=$?"
find _build -maxdepth 4 | grep -v '/lib/.*/' | head -80
cp -r _build/release "$OUT/release-tree" 2>/dev/null
R=$(ls -d _build/release/*/ | head -1); echo "R=$R"
ls -la $R $R/bin $R/releases $R/releases/* 2>&1
for f in $R/bin/*; do echo "===== $f"; cat "$f" | head -400; done
for f in $(find $R/releases -type f | head -20); do echo "===== $f"; head -60 "$f"; done
L=$R/bin/hello_release
case "$(uname -s)" in MINGW*|MSYS*) WIN=1;; *) WIN=0;; esac
if [ $WIN = 0 ]; then
  $L; echo "noargs exit=$?"
  $L help; echo "help exit=$?"
  $L version; echo "version exit=$?"
  $L ping; echo "ping-before exit=$?"
  epmd -names
  ( $L start > $OUT/start.out 2>&1 & echo $! > $OUT/start.pid )
  sleep 15
  cat $OUT/start.out
  $L ping; echo "ping exit=$?"
  $L rpc 'Beamtalk releaseInfo'; echo "rpc exit=$?"
  $L rpc '1 + 2'; echo "rpc3 exit=$?"
  epmd -names
  ps -axo pid,ppid,args | grep -i -E 'beam|epmd|erl|hello' | grep -v grep
  $L stop; echo "stop exit=$?"
  sleep 5
  ps -axo pid,ppid,args | grep -i -E 'beam|epmd|erl|hello' | grep -v grep
  epmd -names
  cat $OUT/start.out
  $L daemon; echo "daemon exit=$?"; sleep 10; $L ping; echo "ping-daemon exit=$?"; $L stop; echo "stop2 exit=$?"
  # shape bump preflight
  cp -r $R $W/prev
  sed -i.bak 's/^\(Actor subclass.*\)$/\1/' src/*.bt
  grep -rn 'state:' src || true
else
  LC=$(cygpath -w $R/bin/hello_release.cmd)
  cmd //c "$LC" help; echo "cmd help exit=$?"
  ( cmd //c "$LC" start > $OUT/startw.out 2>&1 & )
  sleep 25; cat $OUT/startw.out
  cmd //c "$LC" ping; echo "cmd ping exit=$?"
  cmd //c "$LC" rpc "Beamtalk releaseInfo"; echo "cmd rpc exit=$?"
  cmd //c "$LC" stop; echo "cmd stop exit=$?"
  sleep 5; cat $OUT/startw.out
  tasklist | grep -i -E 'erl|beam|epmd'
fi
