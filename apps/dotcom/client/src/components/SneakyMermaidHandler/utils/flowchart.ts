import { layout } from 'dagre-d3-es/src/dagre/index.js'
import { Graph } from 'dagre-d3-es/src/graphlib/index.js'
import type { FlowEdge, FlowSubGraph, FlowVertex } from 'mermaid/dist/diagrams/flowchart/types.js'
import {
	createShapeId,
	Editor,
	TLArrowShapeProps,
	TLFrameShape,
	TLGeoShape,
	TLShapeId,
	toRichText,
	Vec,
} from 'tldraw'
import {
	estimateFlowNodeSize,
	mapEdgeStrokeToDash,
	mapEdgeTypeToArrowhead,
	mapFlowShapeTypeToGeo,
} from './mappings'

const FRAME_PADDING = 40
const FRAME_TOP_PADDING = 50

export function createMermaidFlowchart(
	editor: Editor,
	vertices: Map<string, FlowVertex>,
	edges: FlowEdge[],
	direction: string | undefined,
	subGraphs?: FlowSubGraph[]
) {
	direction = direction || 'TB'

	const hasSubGraphs = subGraphs && subGraphs.length > 0
	if (!hasSubGraphs) {
		createSimpleFlowchart(editor, vertices, edges, direction)
		return
	}

	createFlowchartWithSubgraphs(editor, vertices, edges, direction, subGraphs)
}

function createSimpleFlowchart(
	editor: Editor,
	vertices: Map<string, FlowVertex>,
	edges: FlowEdge[],
	direction: string
) {
	const g = runDagreLayout(vertices, edges, direction, new Map())

	const offset = editor.getViewportPageBounds().center
	const vertexShapeIds = new Map<string, TLShapeId>()

	const { width, height } = g.graph() as { width: number; height: number }
	const halfWidth = width / 2
	const halfHeight = height / 2

	for (const [id, v] of vertices) {
		const pos = g.node(id)
		if (!pos) continue
		const shapeId = createShapeId()
		vertexShapeIds.set(id, shapeId)
		const size = estimateFlowNodeSize(v.type, v.text)

		editor.createShape<TLGeoShape>({
			id: shapeId,
			type: 'geo',
			x: offset.x + pos.x - size.w / 2 - halfWidth,
			y: offset.y + pos.y - size.h / 2 - halfHeight,
			props: {
				geo: mapFlowShapeTypeToGeo(v.type),
				w: size.w,
				h: size.h,
				richText: v.text ? toRichText(v.text) : undefined,
				align: 'middle',
				verticalAlign: 'middle',
				size: 'm',
			},
		})
	}

	createEdges(editor, g, edges, vertexShapeIds)
}

function createFlowchartWithSubgraphs(
	editor: Editor,
	vertices: Map<string, FlowVertex>,
	edges: FlowEdge[],
	direction: string,
	subGraphs: FlowSubGraph[]
) {
	// Build hierarchy: determine which subgraph each node belongs to,
	// and detect nested subgraphs
	const subGraphIds = new Set(subGraphs.map((sg) => sg.id))
	const nodeToSubGraph = new Map<string, string>()
	const subGraphChildren = new Map<string, string[]>()
	const subGraphParent = new Map<string, string>()

	for (const sg of subGraphs) {
		const leafNodes: string[] = []
		for (const nodeId of sg.nodes) {
			if (subGraphIds.has(nodeId)) {
				subGraphParent.set(nodeId, sg.id)
			} else {
				nodeToSubGraph.set(nodeId, sg.id)
				leafNodes.push(nodeId)
			}
		}
		subGraphChildren.set(sg.id, leafNodes)
	}

	// Find top-level nodes (not in any subgraph)
	const topLevelNodeIds = new Set<string>()
	for (const [id] of vertices) {
		if (!nodeToSubGraph.has(id)) {
			topLevelNodeIds.add(id)
		}
	}

	// Find top-level subgraphs (not nested inside another)
	const topLevelSubGraphs = subGraphs.filter((sg) => !subGraphParent.has(sg.id))

	// Ordering: bottom-up (innermost subgraphs first)
	const orderedSubGraphs = orderSubGraphsBottomUp(subGraphs, subGraphParent)

	// Pass 1: layout each subgraph's children to compute frame sizes
	const subGraphSizes = new Map<string, { w: number; h: number }>()
	const subGraphLayouts = new Map<string, Graph>()

	for (const sg of orderedSubGraphs) {
		const childNodeIds = subGraphChildren.get(sg.id) || []
		if (childNodeIds.length === 0 && !hasNestedSubGraphs(sg.id, subGraphParent)) continue

		const childVertices = new Map<string, FlowVertex>()
		for (const nodeId of childNodeIds) {
			const v = vertices.get(nodeId)
			if (v) childVertices.set(nodeId, v)
		}

		// Also add nested subgraphs as nodes with their computed sizes
		const nestedSgIds = getNestedSubGraphIds(sg.id, subGraphParent)
		for (const nestedId of nestedSgIds) {
			const nestedSize = subGraphSizes.get(nestedId)
			if (nestedSize) {
				childVertices.set(nestedId, {
					id: nestedId,
					text: '',
					classes: [],
					styles: [],
					domId: nestedId,
					labelType: 'text',
				} as FlowVertex)
			}
		}

		// Filter edges within this subgraph
		const allChildIds = new Set([...childNodeIds, ...nestedSgIds])
		const childEdges = edges.filter((e) => allChildIds.has(e.start) && allChildIds.has(e.end))

		const childG = runDagreLayout(childVertices, childEdges, direction, subGraphSizes)
		subGraphLayouts.set(sg.id, childG)

		const { width, height } = childG.graph() as { width: number; height: number }
		subGraphSizes.set(sg.id, {
			w: width + FRAME_PADDING * 2,
			h: height + FRAME_PADDING + FRAME_TOP_PADDING,
		})
	}

	// Pass 2: layout the top-level graph
	const topVertices = new Map<string, FlowVertex>()
	for (const id of topLevelNodeIds) {
		const v = vertices.get(id)
		if (v) topVertices.set(id, v)
	}
	for (const sg of topLevelSubGraphs) {
		topVertices.set(sg.id, {
			id: sg.id,
			text: '',
			classes: [],
			styles: [],
			domId: sg.id,
			labelType: 'text',
		} as FlowVertex)
	}

	// Only include edges where both endpoints are top-level entities (nodes
	// or subgraph IDs used directly as edge endpoints). Cross-subgraph
	// node-to-node edges (like c1-->a2) are skipped in the top-level layout
	// so they don't force subgraphs into different ranks — matching how
	// mermaid's dagre handles clusters.
	const topEdges: FlowEdge[] = []
	const topEntityIds = new Set([...topLevelNodeIds, ...topLevelSubGraphs.map((sg) => sg.id)])
	for (const e of edges) {
		if (topEntityIds.has(e.start) && topEntityIds.has(e.end)) {
			topEdges.push(e)
		}
	}

	const mainG = runDagreLayout(topVertices, topEdges, direction, subGraphSizes)

	const offset = editor.getViewportPageBounds().center
	const { width: graphWidth, height: graphHeight } = mainG.graph() as {
		width: number
		height: number
	}
	const halfW = graphWidth / 2
	const halfH = graphHeight / 2

	const shapeIds = new Map<string, TLShapeId>()
	const framePagePositions = new Map<string, { x: number; y: number }>()

	// Create subgraph frames (top-down so parents exist before children)
	const subGraphsByTitle = new Map(subGraphs.map((sg) => [sg.id, sg]))
	for (const sg of subGraphs) {
		const size = subGraphSizes.get(sg.id)
		if (!size) continue

		let frameX: number
		let frameY: number
		let parentFrameId: TLShapeId | undefined
		const parentId = subGraphParent.get(sg.id)

		if (!parentId) {
			const mainPos = mainG.node(sg.id)
			if (!mainPos) continue
			frameX = offset.x + mainPos.x - size.w / 2 - halfW
			frameY = offset.y + mainPos.y - size.h / 2 - halfH
		} else {
			const parentLayout = subGraphLayouts.get(parentId)
			const parentPagePos = framePagePositions.get(parentId)
			const parentSize = subGraphSizes.get(parentId)
			if (!parentLayout || !parentPagePos || !parentSize) continue

			const posInParent = parentLayout.node(sg.id)
			if (!posInParent) continue

			const { width: pGraphW, height: pGraphH } = parentLayout.graph() as {
				width: number
				height: number
			}
			const localX =
				FRAME_PADDING +
				(posInParent.x - size.w / 2) -
				pGraphW / 2 +
				(parentSize.w - FRAME_PADDING * 2) / 2
			const localY =
				FRAME_TOP_PADDING +
				(posInParent.y - size.h / 2) -
				pGraphH / 2 +
				(parentSize.h - FRAME_PADDING - FRAME_TOP_PADDING) / 2

			frameX = parentPagePos.x + localX
			frameY = parentPagePos.y + localY
			parentFrameId = shapeIds.get(parentId)
		}

		framePagePositions.set(sg.id, { x: frameX, y: frameY })

		const frameId = createShapeId()
		shapeIds.set(sg.id, frameId)

		const sgData = subGraphsByTitle.get(sg.id)

		editor.createShape<TLFrameShape>({
			id: frameId,
			type: 'frame',
			x: parentFrameId ? frameX - framePagePositions.get(parentId!)!.x : frameX,
			y: parentFrameId ? frameY - framePagePositions.get(parentId!)!.y : frameY,
			parentId: parentFrameId,
			props: {
				w: size.w,
				h: size.h,
				name: sgData?.title || sg.id,
			},
		})

		// Background rectangle
		const depth = getSubGraphDepth(sg.id, subGraphParent)
		const bgColors = ['grey', 'white'] as const
		const bgOpacities = [0.3, 0.9]
		editor.createShape<TLGeoShape>({
			id: createShapeId(),
			type: 'geo',
			x: 0,
			y: 0,
			parentId: frameId,
			isLocked: true,
			opacity: bgOpacities[depth % bgOpacities.length],
			props: {
				geo: 'rectangle',
				w: size.w,
				h: size.h,
				fill: 'solid',
				color: bgColors[depth % bgColors.length],
				dash: 'solid',
				size: 's',
			},
		})

		// Create leaf nodes inside this frame
		const childG = subGraphLayouts.get(sg.id)
		if (!childG) continue

		const { width: childGraphW, height: childGraphH } = childG.graph() as {
			width: number
			height: number
		}
		const childNodeIds = subGraphChildren.get(sg.id) || []

		for (const nodeId of childNodeIds) {
			const childPos = childG.node(nodeId)
			if (!childPos) continue

			const v = vertices.get(nodeId)
			if (!v) continue

			const nodeSize = estimateFlowNodeSize(v.type, v.text)
			const localX =
				FRAME_PADDING +
				(childPos.x - nodeSize.w / 2) -
				childGraphW / 2 +
				(size.w - FRAME_PADDING * 2) / 2
			const localY =
				FRAME_TOP_PADDING +
				(childPos.y - nodeSize.h / 2) -
				childGraphH / 2 +
				(size.h - FRAME_PADDING - FRAME_TOP_PADDING) / 2

			const shapeId = createShapeId()
			shapeIds.set(nodeId, shapeId)

			editor.createShape<TLGeoShape>({
				id: shapeId,
				type: 'geo',
				x: localX,
				y: localY,
				parentId: frameId,
				props: {
					geo: mapFlowShapeTypeToGeo(v.type),
					w: nodeSize.w,
					h: nodeSize.h,
					richText: v.text ? toRichText(v.text) : undefined,
					align: 'middle',
					verticalAlign: 'middle',
					size: 'm',
				},
			})
		}
	}

	// Create top-level nodes (not in any subgraph)
	for (const id of topLevelNodeIds) {
		const pos = mainG.node(id)
		if (!pos) continue
		const v = vertices.get(id)
		if (!v) continue

		const size = estimateFlowNodeSize(v.type, v.text)
		const shapeId = createShapeId()
		shapeIds.set(id, shapeId)

		editor.createShape<TLGeoShape>({
			id: shapeId,
			type: 'geo',
			x: offset.x + pos.x - size.w / 2 - halfW,
			y: offset.y + pos.y - size.h / 2 - halfH,
			props: {
				geo: mapFlowShapeTypeToGeo(v.type),
				w: size.w,
				h: size.h,
				richText: v.text ? toRichText(v.text) : undefined,
				align: 'middle',
				verticalAlign: 'middle',
				size: 'm',
			},
		})
	}

	// Create all edges
	for (const e of edges) {
		const startId = shapeIds.get(e.start)
		const endId = shapeIds.get(e.end)
		if (!startId || !endId) continue

		createArrowBetweenShapes(editor, startId, endId, {
			label: e.text,
			type: e.type,
			stroke: e.stroke,
			bend: 0,
		})
	}
}

function runDagreLayout(
	vertices: Map<string, FlowVertex>,
	edges: FlowEdge[],
	direction: string,
	subGraphSizes: Map<string, { w: number; h: number }>
): Graph {
	const g = new Graph({ multigraph: true, compound: true })
		.setGraph({
			rankdir: direction,
			nodesep: 50,
			ranksep: 50,
			marginx: 8,
			marginy: 8,
		})
		.setDefaultEdgeLabel(() => ({}))

	for (const [id, v] of vertices) {
		const sgSize = subGraphSizes.get(id)
		if (sgSize) {
			g.setNode(id, { width: sgSize.w, height: sgSize.h })
		} else {
			const size = estimateFlowNodeSize(v.type, v.text)
			g.setNode(id, { width: size.w, height: size.h })
		}
	}

	for (const edge of edges) {
		if (g.hasNode(edge.start) && g.hasNode(edge.end)) {
			g.setEdge(edge.start, edge.end, {
				minlen: edge.length || 1,
			})
		}
	}

	layout(g, {})
	return g
}

function createEdges(
	editor: Editor,
	g: Graph,
	edges: FlowEdge[],
	vertexShapeIds: Map<string, TLShapeId>
) {
	const edgeDataMap = new Map<
		string,
		{ index: number; edge: { points: { x: number; y: number }[] } }
	>()
	let i = 0
	for (const e of g.edges()) {
		edgeDataMap.set(`${e.v}->${e.w}`, { index: i++, edge: g.edge(e.v, e.w, e.name) })
	}

	edges.forEach((e) => {
		const { start, end, text, type, stroke } = e
		const edgeData = edgeDataMap.get(`${start}->${end}`)
		const startId = vertexShapeIds.get(start)!
		const endId = vertexShapeIds.get(end)!
		createArrowBetweenShapes(editor, startId, endId, {
			label: text,
			type,
			stroke,
			bend: edgeData ? getArrowBend(edgeData.edge) : 0,
		})
	})
}

function orderSubGraphsBottomUp(
	subGraphs: FlowSubGraph[],
	parentMap: Map<string, string>
): FlowSubGraph[] {
	const byId = new Map(subGraphs.map((sg) => [sg.id, sg]))
	const visited = new Set<string>()
	const result: FlowSubGraph[] = []

	function visit(id: string) {
		if (visited.has(id)) return
		visited.add(id)
		// Visit children first (bottom-up)
		for (const sg of subGraphs) {
			if (parentMap.get(sg.id) === id) {
				visit(sg.id)
			}
		}
		const sg = byId.get(id)
		if (sg) result.push(sg)
	}

	for (const sg of subGraphs) {
		if (!parentMap.has(sg.id)) {
			visit(sg.id)
		}
	}

	return result
}

function hasNestedSubGraphs(sgId: string, parentMap: Map<string, string>): boolean {
	for (const [, parent] of parentMap) {
		if (parent === sgId) return true
	}
	return false
}

function getNestedSubGraphIds(sgId: string, parentMap: Map<string, string>): string[] {
	const result: string[] = []
	for (const [childId, parent] of parentMap) {
		if (parent === sgId) result.push(childId)
	}
	return result
}

function getSubGraphDepth(sgId: string, parentMap: Map<string, string>): number {
	let depth = 0
	let current = sgId
	while (parentMap.has(current)) {
		current = parentMap.get(current)!
		depth++
	}
	return depth
}

export function createArrowBetweenShapes(
	editor: Editor,
	startShapeId: TLShapeId,
	endShapeId: TLShapeId,
	options: {
		label?: string
		type?: string
		stroke?: string
		bend: number
	}
) {
	const { label, type, stroke, bend } = options

	const startShapePageBounds = editor.getShapePageBounds(startShapeId)
	const endShapePageBounds = editor.getShapePageBounds(endShapeId)

	if (!startShapePageBounds || !endShapePageBounds) return

	const startCenter = startShapePageBounds.center
	const endCenter = endShapePageBounds.center
	const arrowPoint = Vec.Min(startCenter, endCenter)

	const arrowId = createShapeId()

	const arrowProps: Partial<TLArrowShapeProps> = {
		dash: mapEdgeStrokeToDash(stroke),
		start: {
			x: startCenter.x - arrowPoint.x,
			y: startCenter.y - arrowPoint.y,
		},
		end: {
			x: endCenter.x - arrowPoint.x,
			y: endCenter.y - arrowPoint.y,
		},
		arrowheadEnd: mapEdgeTypeToArrowhead(type),
		size: stroke && stroke === 'thick' ? 'l' : 'm',
		bend,
	}

	if (type && type.includes('double_arrow')) arrowProps.arrowheadStart = arrowProps.arrowheadEnd

	if (label) arrowProps.richText = toRichText(label)

	editor.run(() => {
		editor.createShape({
			id: arrowId,
			type: 'arrow',
			x: arrowPoint.x,
			y: arrowPoint.y,
			props: arrowProps,
		})

		editor.createBindings([
			{
				fromId: arrowId,
				toId: startShapeId,
				type: 'arrow',
				props: {
					terminal: 'start',
					normalizedAnchor: { x: 0.5, y: 0.5 },
					isExact: false,
					isPrecise: false,
				},
			},
			{
				fromId: arrowId,
				toId: endShapeId,
				type: 'arrow',
				props: {
					terminal: 'end',
					normalizedAnchor: { x: 0.5, y: 0.5 },
					isExact: false,
					isPrecise: false,
				},
			},
		])
	})
}

export function getArrowBend(edgeData: { points: any[] }) {
	const pts = edgeData.points

	if (pts.length < 2) {
		return 0
	}

	const start = pts[0]
	const end = pts[pts.length - 1]
	const dx = end.x - start.x
	const dy = end.y - start.y
	const len = Math.sqrt(dx * dx + dy * dy)

	if (len === 0) return 0

	let maxDist = 0
	for (let i = 1; i < pts.length - 1; i++) {
		const dist = ((pts[i].x - start.x) * dy - (pts[i].y - start.y) * dx) / len
		if (Math.abs(dist) > Math.abs(maxDist)) {
			maxDist = dist
		}
	}

	const bend = -maxDist * 1.8
	const MAX_BEND = 120
	return Math.max(-MAX_BEND, Math.min(MAX_BEND, bend))
}
