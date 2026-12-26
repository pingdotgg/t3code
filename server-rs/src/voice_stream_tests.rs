//! Exercise the actual socket, embedded worker and synthetic speech module, without a model download.
use super::*;
use tokio_tungstenite::{
    tungstenite::{protocol::frame::coding::CloseCode, Message as Frame},
    MaybeTlsStream, WebSocketStream,
};

fn start() -> Value {
    json!({
        "type": "start",
        "options": {
            "speechLanguage": "en",
            "speechTranslateToEnglish": false,
            "speechCustomWords": [{"term": "Codex", "aliases": ["code x"]}],
            "speechRemoveFillerWords": true,
        }
    })
}

#[test]
fn options_defaults_validation_and_status() {
    let SpeechStreamCommand::Start {
        options,
        audio_encoding,
        partial_text,
    } = stream_command(&start().to_string()).unwrap()
    else {
        panic!()
    };
    assert!(matches!(audio_encoding, SpeechAudioEncoding::Float32));
    assert!(partial_text && options.speech_silence_filtering && options.valid());
    let reply = json!({"revision": 1, "text": {"committed": "code x", "tentative": "now"}});
    assert_eq!(
        stream_update(&reply, false, &options).unwrap(),
        json!({"type": "update", "revision": 1, "text": null})
    );
    for (key, value) in [
        ("audioEncoding", json!("pcm32")),
        ("audioEncoding", Value::Null),
        ("partialText", json!("false")),
        ("partialText", Value::Null),
    ] {
        let mut command = start();
        command[key] = value;
        assert!(stream_command(&command.to_string()).is_err());
    }
    let mut command = start();
    command["options"]["speechHints"] = json!(["Project"]);
    let options = serde_json::from_value(command["options"].clone()).unwrap();
    assert_eq!(
        voice_transcribe::native_options(&options)["vocabulary"],
        json!(["Project", "Codex"])
    );
    assert_eq!(
        voice_transcribe::postprocess("project code x", &options),
        "project Codex"
    );
    for hints in [json!([""]), json!(["a".repeat(51)]), json!(vec!["a"; 9])] {
        command["options"]["speechHints"] = hints;
        let options: voice_transcribe::Options =
            serde_json::from_value(command["options"].clone()).unwrap();
        assert!(!options.valid());
    }
    let id = crate::speech_model_store::catalog()[0].id.clone();
    let status = local_speech_status(&json!({"speechModelId": id}), vec![], true);
    assert_eq!(status["supportsStreamPcm16"], true);
    assert!(status.get("voicePcm16").is_none());
    assert!(unavailable_status().get("supportsStreamPcm16").is_none());
}

#[test]
fn command_and_upload_metadata_limits_are_bytes_not_characters() {
    assert_eq!(SPEECH_MAX_OPTIONS_BYTES, 300_000);
    let mut start = start();
    // A full dictionary of escaped spellings no longer fits the previous 128,000 byte limit.
    let words: Vec<_> = (0..100)
        .map(|i| {
            let word = |j| format!("{i:02}{j}{}", "\u{1}".repeat(47));
            json!({"term": word(0), "aliases": (1..=8).map(word).collect::<Vec<_>>()})
        })
        .collect();
    start["options"]["speechCustomWords"] = json!(words);
    start["options"]["speechHints"] = json!(["語"]);
    let mut cmd = start.to_string();
    assert!(cmd.len() > 128_000);
    cmd.push_str(&" ".repeat(SPEECH_MAX_OPTIONS_BYTES - cmd.len()));
    let SpeechStreamCommand::Start { options, .. } = stream_command(&cmd).unwrap() else {
        panic!()
    };
    assert!(options.valid());
    cmd.push(' ');
    assert!(matches!(
        stream_command(&cmd),
        Err("Invalid speech stream command.")
    ));
    let metadata = start["options"].to_string();
    for size in [300_000, 300_001] {
        let mut body = (size as u32).to_le_bytes().to_vec();
        body.extend_from_slice(metadata.as_bytes());
        body.resize(4 + size, b' ');
        body.extend_from_slice(&0.5_f32.to_le_bytes());
        assert_eq!(voice_transcribe::decode(&body).is_ok(), size == 300_000);
    }
    assert_eq!(voice_transcribe::MAX_BODY, 4 + 300_000 + 16_000 * 4 * 300);
}

#[test]
fn wire_lengths_and_sample_ranges_are_checked_before_widening() {
    use SpeechAudioEncoding::*;
    let signed = [1, 0x00, 0x80, 0x00, 0x40, 0xff, 0x7f, 0xff, 0xff];
    let widened = Pcm16.decode(&signed[1..]).unwrap();
    let floats: Vec<_> = widened
        .chunks_exact(4)
        .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
        .collect();
    assert_eq!(floats, [-1., 0.5, 32767. / 32768., -1. / 32768.]);
    for encoding in [Float32, Pcm16] {
        assert!(encoding.decode(&[]).is_err());
        assert!(encoding.decode(&[0; 3]).is_err());
        assert!(encoding.decode(&vec![0; 64_004]).is_err());
    }
    let max = vec![0; 64_000];
    assert_eq!(Pcm16.decode(&max).unwrap().len(), 128_000);
    assert!(matches!(Float32.decode(&max), Ok(Cow::Borrowed(_))));
    assert!(Float32.decode(&[0; 2]).is_err());
    for invalid in [f32::INFINITY, f32::NAN, -1.2, 1.001] {
        assert!(Float32.decode(&invalid.to_le_bytes()).is_err());
    }
}

type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(config: Value) -> Client {
    let module = url::Url::from_file_path(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mock_speech.mjs"),
    )
    .unwrap()
    .to_string();
    let app = Router::new().route(
        "/ws/voice",
        get(move |ws: WebSocketUpgrade| async move {
            speech_socket(ws, move |_| async move {
                let path = PathBuf::from(config.to_string());
                let worker = StreamWorker::spawn(&path, "cpu", Some(module)).await?;
                Ok((worker, None))
            })
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws/voice"))
        .await
        .unwrap();
    server.abort();
    ws
}

async fn receive(ws: &mut Client) -> Value {
    let frame = tokio::time::timeout(Duration::from_secs(5), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(frame.to_text().unwrap()).unwrap()
}

async fn command(ws: &mut Client, command: Value) {
    ws.send(Frame::Text(command.to_string().into()))
        .await
        .unwrap();
}

async fn closed(ws: &mut Client, expected: CloseCode) {
    let frame = tokio::time::timeout(Duration::from_secs(5), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Frame::Close(Some(close)) = frame else {
        panic!("expected close")
    };
    assert_eq!(close.code, expected);
}

#[tokio::test]
async fn old_client_and_pcm16_pipeline_receive_ordered_updates_and_final_text() {
    for pcm16 in [false, true] {
        let mut ws = connect(json!({"streaming": true, "noPreviews": pcm16})).await;
        let mut init = start();
        if pcm16 {
            init["audioEncoding"] = json!("pcm16");
            init["partialText"] = json!(false);
        }
        command(&mut ws, init).await;
        assert_eq!(receive(&mut ws).await, json!({"type": "ready"}));
        for sample in [16384_i16, -32768] {
            let bytes = if pcm16 {
                sample.to_le_bytes().to_vec()
            } else {
                (sample as f32 / 32768.).to_le_bytes().to_vec()
            };
            ws.send(Frame::Binary(bytes.into())).await.unwrap();
        }
        command(&mut ws, json!({"type":"finish"})).await;
        for revision in 1..=2 {
            let text = if pcm16 {
                Value::Null
            } else {
                json!({"committed":"Codex ", "tentative":"today"})
            };
            assert_eq!(
                receive(&mut ws).await,
                json!({"type":"update", "revision":revision, "text":text})
            );
        }
        assert_eq!(
            receive(&mut ws).await,
            json!({"type":"finished", "text":"Codex 2:0.5:-1"})
        );
        closed(&mut ws, CloseCode::Normal).await;
    }
}

#[tokio::test]
async fn six_minutes_of_audio_cross_windows_without_replaying_or_dropping_samples() {
    for native in [true, false] {
        let mut ws =
            connect(json!({"streaming":native,"longForm":true,"windowLimit":640000})).await;
        let mut init = start();
        init["partialText"] = json!(false);
        if native {
            init["audioEncoding"] = json!("pcm16");
        }
        command(&mut ws, init).await;
        assert_eq!(receive(&mut ws).await["type"], "ready");
        let frame = Frame::Binary(vec![0; 64_000].into());
        let frames = if native { 180 } else { 360 };
        for revision in 1..=frames {
            ws.send(frame.clone()).await.unwrap();
            assert_eq!(
                receive(&mut ws).await,
                json!({"type":"update", "revision":revision, "text":null})
            );
        }
        command(&mut ws, json!({"type":"finish"})).await;
        let text = if native {
            "Codex 4800000:0:0 Codex 960000:0:0".to_owned()
        } else {
            ["cpu:640000"; 9].join(" ")
        };
        assert_eq!(
            receive(&mut ws).await,
            json!({"type":"finished", "text":text})
        );
        closed(&mut ws, CloseCode::Normal).await;
    }
}

#[tokio::test]
async fn malformed_frames_do_not_reach_inference() {
    for (frame, message) in [
        (
            Frame::Text(" ".repeat(300_001).into()),
            "Invalid speech stream command.",
        ),
        (
            Frame::Binary(vec![0; 64_002].into()),
            "Speech audio chunk is too large.",
        ),
        (Frame::Binary(vec![0; 3].into()), STREAM_FAILED),
        (
            Frame::Text(start().to_string().into()),
            "Speech stream already started.",
        ),
    ] {
        let mut ws = connect(json!({"streaming": true})).await;
        let mut init = start();
        init["audioEncoding"] = json!("pcm16");
        command(&mut ws, init).await;
        assert_eq!(receive(&mut ws).await["type"], "ready");
        ws.send(frame).await.unwrap();
        assert_eq!(
            receive(&mut ws).await,
            json!({"type":"error", "message":message})
        );
        closed(&mut ws, CloseCode::Policy).await;
    }
}
