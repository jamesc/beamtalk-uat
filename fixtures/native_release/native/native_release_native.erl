%% Copyright 2026 James Casey
%% SPDX-License-Identifier: Apache-2.0
%%
%% The project's own native module (BT-5721): a constant, and its app's priv/d.txt.
-module(native_release_native).
-export([answer/0, priv_text/0]).

answer() -> 42.

priv_text() ->
    {ok, Bin} = file:read_file(filename:join(code:priv_dir(native_release), "d.txt")),
    Bin.
