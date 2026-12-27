import sys
from collections import defaultdict
st=defaultdict(list); out=[]
for l in open(sys.argv[1]):
  t,k,p,f=l.split(' ',3); t=int(t)/1e6; f=f.strip()
  if k=='C': st[p].append([f,t,len(st[p]),len(out)]); out.append(None)
  else:
    while st[p]:
      g,t0,d,i=st[p].pop()
      if g==f: out[i]=(t0,t-t0,d,p,g); break
mn=float(sys.argv[2]) if len(sys.argv)>2 else 50
z=min(o[0] for o in out if o)
for o in out:
  if o and o[1]>=mn: print(f"{o[0]-z:9.0f} {o[1]:8.0f}ms {'  '*o[2]}{o[4]} {o[3]}")
