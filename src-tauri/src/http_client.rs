use std::time::Duration;

use reqwest::{Client, ClientBuilder};
use rustls::{ClientConfig, RootCertStore};

#[cfg(test)]
pub(crate) mod mock;

fn tls_config(roots: RootCertStore) -> ClientConfig {
    let mut config =
        ClientConfig::builder_with_provider(rustls::crypto::ring::default_provider().into())
            .with_safe_default_protocol_versions()
            .expect("ring supports the default TLS versions")
            .with_root_certificates(roots)
            .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    config
}

pub(crate) fn builder() -> ClientBuilder {
    // Preserve reqwest 0.12's rustls-tls trust anchors. 0.13 defaults to the OS verifier.
    let roots = RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    Client::builder().tls_backend_preconfigured(tls_config(roots))
}

pub(crate) fn google() -> ClientBuilder {
    builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
}
