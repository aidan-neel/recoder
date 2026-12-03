/** Dates and hashes from Go release history and downloads, Node dist, Python releases and Sigstore, and Rust dist manifests. */
const pinned = {
	go: {
		'1.21.0': ['2023-08-08', 'd0398903a16ba2232b389fb31032ddf57cac34efda306a0eebac34f0965a0742'],
		'1.22.0': ['2024-02-06', 'f6c8a87aa03b92c4b0bf3d558e28ea03006eb29db78917daec5cfb6ec1046265'],
		'1.23.0': ['2024-08-13', '905a297f19ead44780548933e0ff1a1b86e8327bb459e92f9c0012569f76f5e3'],
		'1.24.0': ['2025-02-11', 'dea9ca38a0b852a74e81c26134671af7c0fbe65d81b0dc1c5bfe22cf7d4c8858'],
		'1.25.0': ['2025-08-12', '2852af0cb20a13139b3448992e69b868e50ed0f8a1e5940ee1de9e19a123b613']
	},
	node: {
		'18.0.0': ['2022-04-18', '6260d3526dff25d43451ea8e90e0174975b4cd067e8535dc1d85a6d6b29f3043'],
		'20.0.0': ['2023-04-17', '95439a0a836fc858565c7b6a7b1e55d1741901e6f205485e496abbefe973cfce'],
		'22.0.0': ['2024-04-24', '74bb0f3a80307c529421c3ed84517b8f543867709f41e53cd73df99e6442af4d'],
		'24.0.0': ['2025-05-06', 'b760ed6de40c35a25eb011b3cf5943d35d7a76f0c8c331d5a801e10925826cb3']
	},
	python: {
		'3.11.0': ['2022-10-24', '64424e96e2457abbac899b90f9530985b51eef2905951febd935f0e73414caeb'],
		'3.12.0': ['2023-10-02', '51412956d24a1ef7c97f1cb5f70e185c13e3de1f50d131c0aac6338080687afb'],
		'3.13.0': ['2024-10-07', '12445c7b3db3126c41190bfdc1c8239c39c719404e844babbd015a1bc3fafcd4'],
		'3.14.0': ['2025-10-07', '88d2da4eed42fa9a5f42ff58a8bc8988881bd6c547e297e46682c2687638a851']
	},
	rust: {
		'1.81.0': ['2024-09-05', '4ca7c24e573dae2f382d8d266babfddc307155e1a0a4025f3bc11db58a6cab3e'],
		'1.85.0': ['2025-02-20', 'be4ba7b777100c851ab268e95f70f405d28d7813ba60a9bdcf4e88c88acf8602']
	}
} satisfies Record<string, Record<string, readonly [string, string]>>;

const upstream = {
	go: (version: string) => `https://dl.google.com/go/go${version}.linux-amd64.tar.gz`,
	node: (version: string) => `https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.gz`,
	python: (version: string) => `https://www.python.org/ftp/python/${version}/Python-${version}.tgz`,
	rust: (version: string, date: string) =>
		`https://static.rust-lang.org/dist/${date}/rust-${version}-x86_64-unknown-linux-gnu.tar.gz`
};

export function pinnedToolchain(name: keyof typeof pinned, version: string) {
	const catalog: Record<string, readonly [string, string]> = pinned[name];
	const release = catalog[version];

	if (!release) return;

	const [date, digest] = release;

	return { date, digest, url: upstream[name](version, date) };
}
