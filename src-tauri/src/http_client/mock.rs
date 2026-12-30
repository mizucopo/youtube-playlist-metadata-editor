// Test-only TLS endpoint. Resolve every hostname to the loopback listener.
use std::{io, net::SocketAddr, sync::Arc, time::Duration};

use axum::{Router, serve::Listener};
use reqwest::{Client, ClientBuilder, dns};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::{TlsAcceptor, rustls, server::TlsStream};

struct Loopback(SocketAddr);

impl dns::Resolve for Loopback {
    fn resolve(&self, _: dns::Name) -> dns::Resolving {
        let addresses: dns::Addrs = Box::new(std::iter::once(self.0));
        Box::pin(async move { Ok(addresses) })
    }
}

struct TlsListener(TcpListener, TlsAcceptor);

impl Listener for TlsListener {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            let (stream, addr) = self.0.accept().await.unwrap();
            // Certificate rejection is expected in the negative tests.
            if let Ok(stream) = self.1.accept(stream).await {
                return (stream, addr);
            }
        }
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.0.local_addr()
    }
}

pub(crate) struct MockHttps {
    address: SocketAddr,
    certificate: rustls::pki_types::CertificateDer<'static>,
}

impl MockHttps {
    pub(crate) async fn start(host: &str, app: Router) -> Self {
        let key = rcgen::generate_simple_self_signed(vec![host.to_owned()]).unwrap();
        let certificate = key.cert.der().clone();
        let private_key =
            rustls::pki_types::PrivatePkcs8KeyDer::from(key.signing_key.serialize_der());
        let config = rustls::ServerConfig::builder_with_provider(
            rustls::crypto::ring::default_provider().into(),
        )
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certificate.clone()], private_key.into())
        .unwrap();
        let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = tcp.local_addr().unwrap();
        let listener = TlsListener(tcp, TlsAcceptor::from(Arc::new(config)));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            address,
            certificate,
        }
    }

    fn route(&self, builder: ClientBuilder) -> ClientBuilder {
        builder
            .no_proxy()
            .dns_resolver(Arc::new(Loopback(self.address)))
            .timeout(Duration::from_secs(5))
    }

    pub(crate) fn client(&self, builder: ClientBuilder) -> Client {
        let mut roots = rustls::RootCertStore::empty();
        roots.add(self.certificate.clone()).unwrap();
        self.route(builder)
            .tls_backend_preconfigured(super::tls_config(roots))
            .build()
            .unwrap()
    }
}

#[tokio::test]
async fn tls_requires_a_trusted_certificate_for_the_requested_host() {
    let server = MockHttps::start(
        "mock.test",
        Router::new().route("/", axum::routing::get(|| async { "ok" })),
    )
    .await;
    let url = "https://mock.test/";
    let client = server.route(super::google()).build().unwrap();
    assert!(client.get(url).send().await.unwrap_err().is_connect());
    let trusted = server.client(super::google());
    assert_eq!(
        trusted.get(url).send().await.unwrap().text().await.unwrap(),
        "ok"
    );
    assert!(
        trusted
            .get("https://wrong.test/")
            .send()
            .await
            .unwrap_err()
            .is_connect()
    );
}
