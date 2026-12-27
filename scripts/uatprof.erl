-module(uatprof).
-export([start/1, stop/0, info/0, fns/0, loop/1]).
%% Trace calls of the sync's modules in every process, with timestamps, to a text file.
mods() -> [beamtalk_workspace_project_sync, beamtalk_workspace_dependency_sync, beamtalk_workspace_build_provenance,
           beamtalk_workspace_native_build, beamtalk_workspace_meta, beamtalk_compiler_server, beamtalk_compiler_port, beamtalk_compiler,
           beamtalk_repl_loader, beamtalk_repl_loader_reload, beamtalk_repl_loader_support, beamtalk_repl_loader_recompile,
           beamtalk_repl_loader_protocol, beamtalk_hot_reload, beamtalk_module_activation, beamtalk_fifo_lock,
           beamtalk_workspace_project_files, beamtalk_repl_eval, beamtalk_class_guard].
fns() -> [{beamtalk_workspace_project_sync,F} || F <- [sync_project,check_min_beamtalk,do_sync_project,do_sync_project_clean,settle_stamps,tracked_protocols,handle_deleted_files,protocol_uses,put_off,unsaved_sources,classify_files_by_change,recompile_subclasses]] ++
  [{beamtalk_workspace_dependency_sync,F} || F <- [build_if_changed,load_changed,changed_packages,loaded_package_modules,load_changed_code,changed_files,live_edits,registered_protocols,still_tracked,refresh_metadata,record_order,activate_dependency_modules]] ++
  [{beamtalk_workspace_build_provenance,F} || F <- [collect_stale_dep_provenance,project_provenance_stale]] ++
  [{beamtalk_workspace_native_build,F} || F <- [regenerate_native_class_header,write_native_class_header,compile_native_erl_files]] ++
  [{beamtalk_workspace_project_files,find_bt_files},{beamtalk_workspace_meta,sync_started},{beamtalk_module_activation,load_app_from_ebin},{beamtalk_repl_loader,reload_class_file},{beamtalk_repl_loader_reload,compile_reload_source},{beamtalk_repl_loader_reload,install_compiled},{beamtalk_compiler_server,dependency_state},{beamtalk_compiler_server,batch_interfaces},{beamtalk_compiler_server,compile},{beamtalk_compiler_server,compile_core_erlang},{beamtalk_compiler_server,check_min_beamtalk},{beamtalk_hot_reload,trigger_code_changes}].
start(File) ->
    Self = self(),
    P = spawn(fun() -> process_flag(message_queue_data, off_heap), {ok, F} = file:open(File, [write, raw, delayed_write]), register(uatprof_t, self()), Self ! ok, loop(F) end),
    receive ok -> ok end,
    [begin _ = code:ensure_loaded(M), erlang:trace_pattern({M,Fn,'_'}, [{'_',[],[{return_trace}]}], [local]) end || {M,Fn} <- fns()],
    erlang:trace(all, true, [call, monotonic_timestamp, {tracer, P}]), ok.
stop() -> erlang:trace(all, false, [call]), uatprof_t ! {stop, self()}, receive done -> ok end.
info() -> erlang:system_info(schedulers_online).
loop(F) -> receive
  {trace_ts,Pid,call,{M,Fn,A},T} -> file:write(F, io_lib:format("~w C ~w ~s:~s/~w~n",[T,Pid,M,Fn,length(A)])), loop(F);
  {trace_ts,Pid,return_from,{M,Fn,N},_,T} -> file:write(F, io_lib:format("~w R ~w ~s:~s/~w~n",[T,Pid,M,Fn,N])), loop(F);
  {stop,W} -> file:close(F), W ! done;
  _ -> loop(F) end.
