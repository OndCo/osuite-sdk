class Osuite < Formula
  desc "Governed action SDK and runtime hooks for AI agents"
  homepage "https://ond.cc/osuite"
  url "https://github.com/OndCo/osuite-sdk/releases/download/v2.29.0/osuite-2.29.0.tgz"
  sha256 "9ea30c2fe26fe7396e80467552f87e2f8ae244ff44bb9029505e2c878e7db410"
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
