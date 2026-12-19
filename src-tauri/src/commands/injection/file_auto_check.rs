// Automatic file-update check commands
// ---------------------------------------------------------------------------
//
// The check itself runs in the Rust `file_auto_check` service so it keeps
// running while the app is in the background. The same service also serves the
// interactive check and the update the user confirms, so there is one check ->
// compare -> apply pipeline for both modes.

/// Return the last background check result and the current timer state.
#[tauri::command]
pub fn get_file_auto_check_state(
    state: tauri::State<'_, AppHandleState>,
) -> Result<serde_json::Value, String> {
    serde_json::to_value(state.custom.file_auto_check.state())
        .map_err(|e| format!("Failed to serialize automatic check state: {e}"))
}

/// Run a full check for the interactive "check now" action.
///
/// The result always has automatic downloading disabled: the UI stages the
/// changes and asks the user to confirm them.
#[tauri::command]
pub async fn check_file_updates(app_handle: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let report = crate::custom::file_auto_check::check_manually(&app_handle).await?;
    serde_json::to_value(report)
        .map_err(|e| format!("Failed to serialize file update check: {e}"))
}

/// Apply the updates the user confirmed.
#[tauri::command]
pub async fn apply_file_updates(
    app_handle: tauri::AppHandle,
    request: crate::custom::file_auto_check::ApplyFileUpdatesRequest,
) -> Result<serde_json::Value, String> {
    let result =
        crate::custom::file_auto_check::apply_manual_updates(&app_handle, request).await?;
    serde_json::to_value(result)
        .map_err(|e| format!("Failed to serialize file update application: {e}"))
}

/// Restart the background countdown from now.
///
/// The interactive check runs through the same service as the scheduler, but
/// it does not move the timer itself; telling the scheduler keeps the two from
/// firing a second check moments apart.
#[tauri::command]
pub fn rebase_file_auto_check_schedule(
    state: tauri::State<'_, AppHandleState>,
) -> Result<(), String> {
    state.custom.file_auto_check.request_rebase();
    Ok(())
}
