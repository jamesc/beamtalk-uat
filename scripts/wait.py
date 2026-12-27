import sys
N=["cpu","ping","cwd_raw","cwd_srv","link_raw","link_srv"]
R=[list(map(int,l.split())) for l in open(sys.argv[1]) if len(l.split())==7]
def show(t,rows):
  print(t,len(rows),"samples; ms p50 p90 p99 max")
  for i,n in enumerate(N,1):
    v=sorted(r[i]/1000 for r in rows); q=lambda p:v[min(len(v)-1,int(len(v)*p))]
    print(f"  {n:9s}{q(.5):9.3f}{q(.9):9.3f}{q(.99):9.3f}{v[-1]:9.1f}")
show("all",R)
bad=[r for r in R if r[4]>20000 or r[6]>20000]
if bad: show("samples with a file-server call over 20 ms",bad)
