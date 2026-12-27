-module(waitprobe).
-export([start/2, stop/0]).
%% Time single operations that differ in what they need:
%% ping: another Erlang process; cwd_raw: a dirty I/O thread, no disk; cwd_srv: the same through the file server;
%% link_raw/link_srv: a path lookup; cpu: only this process.
start(File, Dir) ->
  Self = self(),
  spawn(fun() -> register(waitprobe_p, self()), {ok,F}=file:open(File,[write,raw,delayed_write]),
    E = spawn_link(fun Echo() -> receive {P,R} -> P ! R, Echo() end end), Self ! ok, loop(F, E, Dir) end),
  receive ok -> ok end.
stop() -> waitprobe_p ! {stop, self()}, receive done -> ok end.
loop(F, E, Dir) ->
  receive {stop,W} -> file:close(F), W ! done after 5 ->
    T0 = os:system_time(millisecond),
    R = [t(X) || X <- [fun() -> lists:sum(lists:seq(1,2000)) end,
      fun() -> M=make_ref(), E ! {self(),M}, receive M -> ok end end,
      fun() -> prim_file:get_cwd() end, fun() -> file:get_cwd() end,
      fun() -> prim_file:read_link(Dir) end, fun() -> file:read_link(Dir) end]],
    file:write(F, [io_lib:format("~w", [T0]), [io_lib:format(" ~w", [X]) || X <- R], "\n"]), loop(F, E, Dir) end.
t(Fn) -> A = erlang:monotonic_time(microsecond), Fn(), erlang:monotonic_time(microsecond)-A.
