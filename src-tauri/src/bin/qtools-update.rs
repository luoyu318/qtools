#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use qtools_lib::update;
use std::{collections::HashSet, env, path::PathBuf, process};

fn usage() -> ! {
    eprintln!(
        "qtools-update --root DIR --package FILE --expected-bytes N --expected-sha256 HEX \
         --version VERSION --sequence N --wait-pid PID --launch EXE --backup-directory DIR \
         --profile-directory DIR [--managed FILE]..."
    );
    process::exit(2);
}

fn main() {
    let mut args = env::args_os().skip(1);
    let mut root = None;
    let mut package = None;
    let mut expected_bytes = None;
    let mut expected_sha256 = None;
    let mut version = None;
    let mut sequence = None;
    let mut wait_pid = None;
    let mut launch = None;
    let mut backup_directory = None;
    let mut profile_directory = None;
    let mut managed = HashSet::new();
    while let Some(arg) = args.next() {
        match arg.to_string_lossy().as_ref() {
            "--root" => root = args.next().map(PathBuf::from),
            "--package" => package = args.next().map(PathBuf::from),
            "--expected-bytes" => {
                expected_bytes = args
                    .next()
                    .and_then(|value| value.to_string_lossy().parse::<u64>().ok())
            }
            "--expected-sha256" => {
                expected_sha256 = args
                    .next()
                    .map(|value| value.to_string_lossy().into_owned())
            }
            "--version" => {
                version = args
                    .next()
                    .map(|value| value.to_string_lossy().into_owned())
            }
            "--sequence" => {
                sequence = args
                    .next()
                    .and_then(|value| value.to_string_lossy().parse::<u64>().ok())
            }
            "--wait-pid" => {
                wait_pid = args
                    .next()
                    .and_then(|value| value.to_string_lossy().parse::<u32>().ok())
            }
            "--launch" => launch = args.next().map(PathBuf::from),
            "--backup-directory" => backup_directory = args.next().map(PathBuf::from),
            "--profile-directory" => profile_directory = args.next().map(PathBuf::from),
            "--managed" => {
                if let Some(value) = args.next() {
                    managed.insert(PathBuf::from(value));
                }
            }
            _ => usage(),
        }
    }
    let (
        Some(root),
        Some(package),
        Some(expected_bytes),
        Some(expected_sha256),
        Some(version),
        Some(sequence),
        Some(wait_pid),
        Some(launch),
        Some(backup_directory),
        Some(profile_directory),
    ) = (
        root,
        package,
        expected_bytes,
        expected_sha256,
        version,
        sequence,
        wait_pid,
        launch,
        backup_directory,
        profile_directory,
    )
    else {
        usage()
    };
    let mut managed_files: Vec<_> = managed.into_iter().collect();
    managed_files.sort();
    if managed_files.is_empty() {
        eprintln!("qtools-update: no managed release files supplied");
        process::exit(1);
    }
    if let Err(error) = update::run_portable_helper(
        &root,
        &package,
        expected_bytes,
        &expected_sha256,
        &version,
        sequence,
        wait_pid,
        &launch,
        &backup_directory,
        &profile_directory,
        &managed_files,
    ) {
        eprintln!("qtools-update: {error}");
        process::exit(1);
    }
}
