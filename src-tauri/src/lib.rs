use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_shell::process::{Command, CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use tokio::sync::Mutex;

#[derive(Default)]
pub struct AppState {
    active_child: Mutex<Option<CommandChild>>,
    encoding: Mutex<()>,
    cancelled: AtomicBool,
    job_id: AtomicU32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressionOptions {
    #[serde(default)]
    output_format: OutputFormat,
    trim: Option<TrimRange>,
    #[serde(default)]
    job_id: u32,
    #[serde(default)]
    retry: bool,
    pub codec: String,
    pub frame_rate: Option<u32>,
    pub method: String,              // "target_size" | "target_quality"
    pub target_size_mb: Option<f64>, // Used when method == "target_size"
    pub crf: Option<u8>,             // Used when method == "target_quality"
    pub legacy_compatible: bool,     // "Make video compatible with old devices?"
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrimRange {
    start_seconds: f64,
    end_seconds: Option<f64>,
}

#[derive(Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum OutputFormat {
    #[default]
    Mp4,
    Mkv,
    Mov,
    Webm,
    Gif,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CompressionResult {
    output_path: String,
    size_bytes: Option<u64>,
}

const OUTPUT_EXISTS: &str = "A file with that output name already exists. Choose a different name.";

fn publish_output(
    mut temporary: tempfile::TempPath,
    requested: &Path,
    retry: bool,
) -> Result<CompressionResult, String> {
    let size_bytes = std::fs::metadata(&temporary).ok().map(|file| file.len());
    let mut candidate = requested.to_path_buf();
    let mut suffix = 2;
    loop {
        match temporary.persist_noclobber(&candidate) {
            Ok(()) => {
                return Ok(CompressionResult {
                    output_path: candidate.to_string_lossy().into_owned(),
                    size_bytes,
                });
            }
            Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                if !retry {
                    return Err(OUTPUT_EXISTS.into());
                }
                temporary = error.path;
                let mut name = requested.file_stem().unwrap_or_default().to_os_string();
                name.push(format!(" ({suffix})"));
                suffix += 1;
                if let Some(extension) = requested.extension() {
                    name.push(".");
                    name.push(extension);
                }
                candidate = requested.with_file_name(name);
            }
            Err(error) => return Err(format!("Could not save the output: {}", error.error)),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressPayload {
    job_id: u32,
    percent: f64,
    speed: String,
    stage: String, // "Pass 1/2", "Pass 2/2", "Encoding", or "Complete"
}

fn ffmpeg_executable(tool: &str) -> Result<PathBuf, String> {
    let filename = format!("{tool}.exe");
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(&filename))
        .find(|path| path.is_file())
        .ok_or_else(|| format!(
            "{filename} was not found. Install FFmpeg, add its bin folder to PATH, and restart Compressinator."
        ))
}

fn ffmpeg_command(app: &AppHandle, tool: &str) -> Result<Command, String> {
    Ok(app.shell().command(ffmpeg_executable(tool)?))
}

#[tauri::command]
fn check_ffmpeg() -> Result<(), String> {
    ffmpeg_executable("ffmpeg")?;
    ffmpeg_executable("ffprobe")?;
    Ok(())
}

async fn probe_duration_seconds(app: &AppHandle, input_path: &str) -> Result<f64, String> {
    let output = ffmpeg_command(app, "ffprobe")?
        .args([
            "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            input_path,
        ])
        .output()
        .await
        .map_err(|e| e.to_string())?;

    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).to_string());
    }

    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<f64>()
        .map_err(|_| "Failed to read video duration".to_string())
}

#[tauri::command]
async fn probe_video_metadata(app: AppHandle, input_path: String) -> Result<serde_json::Value, String> {
    let output = ffmpeg_command(&app, "ffprobe")?
        .args([
            "-v", "error",
            "-select_streams", "V:0",
            "-show_entries", "stream=height,avg_frame_rate:format=duration",
            "-of", "json",
            "-i", &input_path,
        ])
        .output()
        .await
        .map_err(|e| e.to_string())?;

    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }
    serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())
}

#[tauri::command]
async fn video_thumbnail(
    app: AppHandle,
    input_path: String,
    at_seconds: Option<f64>,
    preview: Option<bool>,
) -> Result<tauri::ipc::Response, String> {
    let mut args = vec!["-v".into(), "error".into(), "-threads".into(), "1".into()];
    if let Some(seconds) = at_seconds {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err("Invalid preview time.".into());
        }
        args.extend(["-ss".into(), format!("{seconds:.6}")]);
    }
    let scale = if preview.unwrap_or_default() {
        "scale='min(960,iw)':-2"
    } else {
        "scale=192:-2"
    };
    args.extend(
        ["-i", &input_path, "-map", "0:V:0", "-frames:v", "1", "-vf", scale,
         "-c:v", "mjpeg", "-threads", "1", "-f", "image2pipe", "pipe:1"]
            .into_iter().map(String::from),
    );
    let (mut events, _child) = ffmpeg_command(&app, "ffmpeg")?
        .args(args)
        .set_raw_out(true)
        .spawn()
        .map_err(|e| e.to_string())?;

    let mut thumbnail = Vec::new();
    let mut succeeded = false;
    while let Some(event) = events.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => thumbnail.extend(bytes),
            CommandEvent::Terminated(payload) => succeeded = payload.code == Some(0),
            _ => {}
        }
    }

    if succeeded && !thumbnail.is_empty() {
        Ok(tauri::ipc::Response::new(thumbnail))
    } else {
        Err("Unable to extract a video thumbnail.".into())
    }
}

async fn run_ffmpeg_pass(
    app: &AppHandle,
    state: &State<'_, AppState>,
    args: Vec<String>,
    duration_us: f64,
    stage: &str,
    progress_offset: f64,
    progress_weight: f64,
) -> Result<(), String> {
    let mut active_child = state.active_child.lock().await;
    if state.cancelled.load(Ordering::Relaxed) {
        return Err("Compression cancelled.".into());
    }
    let (mut rx, child) = ffmpeg_command(app, "ffmpeg")?
        .args(&args)
        .spawn()
        .map_err(|e| e.to_string())?;

    *active_child = Some(child);
    drop(active_child);
    let mut speed = String::from("0x");

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                for line in text.lines() {
                    if let Some(s) = line.strip_prefix("speed=") {
                        speed = s.trim().to_string();
                    } else if let Some(us_str) = line.strip_prefix("out_time_us=") {
                        if let Ok(us) = us_str.trim().parse::<f64>() {
                            let pass_pct = (us / duration_us).clamp(0.0, 1.0);
                            let total_pct =
                                (progress_offset + pass_pct * progress_weight).clamp(0.0, 99.9);
                            let _ = app.emit(
                                "compression-progress",
                                ProgressPayload {
                                    job_id: state.job_id.load(Ordering::Relaxed),
                                    percent: total_pct,
                                    speed: speed.clone(),
                                    stage: stage.to_string(),
                                },
                            );
                        }
                    }
                }
            }
            CommandEvent::Terminated(payload) => {
                *state.active_child.lock().await = None;
                if payload.code != Some(0) {
                    return Err(if state.cancelled.load(Ordering::Relaxed) {
                        "Compression cancelled."
                    } else {
                        "Encoding stopped or failed."
                    }
                    .into());
                }
                return Ok(());
            }
            _ => {}
        }
    }

    *state.active_child.lock().await = None;
    Err("Encoding ended without an exit status.".into())
}

#[tauri::command]
async fn compress_video(
    app: AppHandle,
    state: State<'_, AppState>,
    input_path: String,
    output_path: String,
    options: CompressionOptions,
) -> Result<CompressionResult, String> {
    let _encoding = state.encoding.try_lock().map_err(|_| "Another video is already encoding.")?;
    state.cancelled.store(false, Ordering::Relaxed);
    state.job_id.store(options.job_id, Ordering::Relaxed);
    let requested = Path::new(&output_path);
    if !options.retry
        && requested.try_exists().map_err(|err| format!("Could not check the output filename: {err}"))?
    {
        return Err(OUTPUT_EXISTS.into());
    }

    let source_duration = probe_duration_seconds(&app, &input_path).await?;
    let trim = options.trim.unwrap_or_default();
    let end_seconds = trim.end_seconds.unwrap_or(source_duration);
    let duration_sec = end_seconds - trim.start_seconds;
    if !source_duration.is_finite()
        || !trim.start_seconds.is_finite()
        || trim.start_seconds < 0.0
        || !end_seconds.is_finite()
        || end_seconds > source_duration
        || duration_sec < 0.000_001
    {
        return Err("Enter a trim range within the video, with End after Start.".into());
    }
    let duration_us = (duration_sec * 1_000_000.0).max(1.0);

    let folder = requested.parent().filter(|parent| !parent.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    let temporary_folder = tempfile::Builder::new()
        .prefix(".compressinator-")
        .tempdir_in(folder)
        .map_err(|err| format!("Could not prepare the output folder: {err}"))?;
    let temporary = tempfile::NamedTempFile::new_in(temporary_folder.path())
        .map_err(|err| format!("Could not prepare a temporary output: {err}"))?
        .into_temp_path();
    let temporary_path = temporary.to_string_lossy().into_owned();

    let mut input_args = Vec::new();
    if trim.start_seconds > 0.0 {
        input_args.extend(["-ss".into(), format!("{:.6}", trim.start_seconds)]);
    }
    input_args.extend(["-i".into(), input_path]);
    if trim.end_seconds.is_some() {
        input_args.extend(["-t".into(), format!("{duration_sec:.6}")]);
    }

    if options.output_format == OutputFormat::Gif {
        let mut args = vec!["-y".into()];
        args.extend(input_args);
        args.extend([
            "-filter_complex",
            "[0:V:0]fps=12,scale='min(480,iw)':-1:flags=lanczos,split[frames][colors];[colors]palettegen=stats_mode=single[palette];[frames][palette]paletteuse=new=1[gif]",
            "-map", "[gif]", "-an", "-loop", "0", "-f", "gif",
            "-progress", "pipe:1", "-nostats", &temporary_path,
        ].into_iter().map(String::from));
        run_ffmpeg_pass(&app, &state, args, duration_us, "Converting", 0.0, 100.0).await?;
        return publish_output(temporary, requested, options.retry);
    }

    let webm = options.output_format == OutputFormat::Webm;
    let legacy = options.legacy_compatible && !webm;
    let (codec, preset) = if webm {
        ("libvpx-vp9", None)
    } else {
        let (codec, preset) = match (legacy, options.codec.as_str()) {
            (_, "libx264-fast") => ("libx264", "veryfast"),
            (true, _) | (false, "libx264") => ("libx264", "medium"),
            (false, "libx265-fast") => ("libx265", "veryfast"),
            (false, "libx265") => ("libx265", "medium"),
            (false, _) => return Err("Unsupported video encoder.".into()),
        };
        (codec, Some(preset))
    };

    let mut compat_flags: Vec<String> = vec!["-pix_fmt".into(), "yuv420p".into()];
    if let Some(preset) = preset {
        compat_flags.extend(["-preset".into(), preset.into()]);
    }
    if let Some(frame_rate) = options.frame_rate {
        if !matches!(frame_rate, 24 | 25 | 30 | 50 | 60) {
            return Err("Unsupported output frame rate.".into());
        }
        compat_flags.extend(["-r:v".into(), frame_rate.to_string()]);
    }
    if legacy {
        compat_flags.extend([
            "-profile:v".into(),
            "baseline".into(),
            "-level".into(),
            "3.1".into(),
        ]);
    }
    let muxer = match options.output_format {
        OutputFormat::Mp4 => "mp4",
        OutputFormat::Mkv => "matroska",
        OutputFormat::Mov => "mov",
        OutputFormat::Webm => "webm",
        OutputFormat::Gif => unreachable!(),
    };
    let audio_codec = if webm { "libopus" } else { "aac" };
    let mut output_flags = vec![
        "-c:a".into(), audio_codec.into(), "-b:a".into(), "128k".into(),
        "-f".into(), muxer.into(), "-progress".into(), "pipe:1".into(), "-nostats".into(),
    ];
    if matches!(options.output_format, OutputFormat::Mp4 | OutputFormat::Mov) {
        output_flags.extend(["-movflags".into(), "+faststart".into()]);
    }

    if options.method == "target_size" {
        let target_mb = options
            .target_size_mb
            .filter(|&mb| mb > 0.0 && mb <= 10240.0)
            .ok_or("Target size must be between 0.1 MB and 10,240 MB (10 GB).")?;

        let audio_kbps = 128.0;
        let total_kbps = (target_mb * 8000.0 * 0.95) / duration_sec;
        let video_kbps = (total_kbps - audio_kbps).max(100.0).round() as u64;
        let bitrate_str = format!("{}k", video_kbps);

        let passlog_prefix = temporary_folder.path()
            .join("ffmpeg-pass")
            .to_string_lossy()
            .to_string();

        let null_sink = if cfg!(target_os = "windows") {
            "NUL"
        } else {
            "/dev/null"
        };

        // PASS 1: Complexity analysis
        let mut pass1_args = vec!["-y".into()];
        pass1_args.extend(input_args.clone());
        pass1_args.extend([
            "-c:v".into(),
            codec.into(),
            "-b:v".into(),
            bitrate_str.clone(),
            "-pass".into(),
            "1".into(),
            "-passlogfile".into(),
            passlog_prefix.clone(),
        ]);
        pass1_args.extend(compat_flags.clone());
        pass1_args.extend([
            "-an".into(),
            "-f".into(),
            "null".into(),
            "-progress".into(),
            "pipe:1".into(),
            "-nostats".into(),
            null_sink.into(),
        ]);

        run_ffmpeg_pass(&app, &state, pass1_args, duration_us, "Pass 1/2", 0.0, 45.0).await?;

        // PASS 2: Final encode
        let mut pass2_args = vec!["-y".into()];
        pass2_args.extend(input_args);
        pass2_args.extend([
            "-c:v".into(),
            codec.into(),
            "-b:v".into(),
            bitrate_str,
            "-pass".into(),
            "2".into(),
            "-passlogfile".into(),
            passlog_prefix,
        ]);
        pass2_args.extend(compat_flags);
        pass2_args.extend(output_flags);
        pass2_args.push(temporary_path);

        run_ffmpeg_pass(&app, &state, pass2_args, duration_us, "Pass 2/2", 45.0, 55.0).await?;
    } else {
        // Single-pass CRF
        let crf_val = options.crf.unwrap_or(23).to_string();
        let mut args = vec!["-y".into()];
        args.extend(input_args);
        args.extend([
            "-c:v".into(),
            codec.into(),
            "-crf".into(),
            crf_val,
        ]);
        if webm {
            args.extend(["-b:v".into(), "0".into()]);
        }
        args.extend(compat_flags);
        args.extend(output_flags);
        args.push(temporary_path);

        run_ffmpeg_pass(&app, &state, args, duration_us, "Encoding", 0.0, 100.0).await?;
    }

    let result = publish_output(temporary, requested, options.retry)?;
    let _ = app.emit(
        "compression-progress",
        ProgressPayload {
            job_id: options.job_id,
            percent: 100.0,
            speed: "Done".into(),
            stage: "Complete".into(),
        },
    );

    Ok(result)
}

#[tauri::command]
async fn cancel_compression(state: State<'_, AppState>) -> Result<(), String> {
    let mut active_child = state.active_child.lock().await;
    state.cancelled.store(true, Ordering::Relaxed);
    if let Some(child) = active_child.take() {
        child.kill().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            check_ffmpeg,
            probe_video_metadata,
            video_thumbnail,
            compress_video,
            cancel_compression
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
