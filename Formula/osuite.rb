class Osuite < Formula
  desc "Governed action SDK and runtime hooks for AI agents"
  homepage "https://ond.cc/osuite"
  url "https://github.com/OndCo/osuite-sdk/releases/download/v3.4.0/osuite-3.4.0.tgz"
  sha256 "09b2563a0bb8145bcc862d1775586599a097c24f7c2f1831af5214ceaa2c32d4"
  license "MIT"

  depends_on "node"
  depends_on "git"

  def install
    libexec.install Dir["*"]
    (bin/"osuite").write_env_script libexec/"cli.js", PATH: "#{Formula["node"].opt_bin}:#{ENV["PATH"]}"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/osuite --version")
  end
end
