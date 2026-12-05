%% Copyright 2026 James Casey
%% SPDX-License-Identifier: Apache-2.0
%%
%% The dependency's native module (BT-5721): a constant, and its own app's priv/dep.txt.
-module(native_release_dep_native).
-export([answer/0, priv_text/0]).

answer() -> 7.

priv_text() ->
    {ok, Bin} = file:read_file(filename:join(code:priv_dir(native_release_dep), "dep.txt")),
    Bin.
